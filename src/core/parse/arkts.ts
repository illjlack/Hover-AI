/**
 * ArkTS / TypeScript 符号抽取（04 §5.8 降级链的 **tree-sitter 档**）。
 *
 * 设计依据：`docs/design/04-symbol-resolution.md` §5（尤其 §5.4 / §5.7 / §5.8）、
 * `docs/design/05-engineering.md` §M5（交付物原文：「tree-sitter typescript 语法 +
 * 启发式（无符号服务，装饰器/宏按文本处理），明确标注『ArkTS 支持为尽力而为』」）、
 * `docs/design/01-content-layers.md` §6.5（悬停在 ArkTS/TS 上时 L3 置灰）。
 *
 * ## 本模块只做第 4 档，不是第 1–3 档
 *
 * 04 §5.8 的完整降级链是 `'ls' | 'ls-cold' | 'ast-only' | 'tree-sitter' | 'none'`。
 * 本模块只实现 **`'tree-sitter'` 与 `'none'`**，另外三档登记为待办，理由不是「懒得做」：
 *
 * 1. `ls` / `ls-cold` / `ast-only` 三档的共同前提是 `ohos-typescript` 这个包。
 *    它**不在** `package.json` 的依赖里（现有 devDependencies 只有 `typescript` /
 *    `tree-sitter-*` / `web-tree-sitter`）。引入它等于新增一个 20MB 级依赖，并把
 *    「按模块起常驻 TS Program（04 §5.3.4 实测 300–700MB RSS）」这整套资源生命周期
 *    带进扩展宿主——这是需要指挥官拍板的架构决策，不是本模块能自行决定的事。
 * 2. 05 §M5 的交付物原文写的就是「tree-sitter typescript 语法 + 启发式」，没有要求 LS。
 * 3. 04 §5.8 里 `tree-sitter` 是倒数第二档，它的定位本来就是「TS 也不可用时的兜底」，
 *    而不是「主路径」。本模块把这一档做扎实，接线层（`extract.ts`）先按这一档出结果，
 *    后续如果指挥官批准引入 `ohos-typescript`，再在 `ArktsMode` 里加档，本文件的
 *    `ArktsRawSymbol` 字段不用改。
 *
 * 因此 `ArktsMode` 只有 `'tree-sitter' | 'none'` 两个取值；**不要**为了让类型看起来
 * 「完整」而把 `'ls'` 等加进来——加了就必须有人实现它，否则就是永远走不到的分支。
 *
 * ## 与 `cpp.ts` 的 `RawSymbol` 为什么不共用
 *
 * 两套 grammar 的节点类型完全不同：TS 有 `class_declaration` / `method_definition` /
 * `public_field_definition` / `decorator`，C++ 一个都没有；反过来 `class_specifier` /
 * `function_declarator` / `translation_unit` 在 TS 里也不存在。共用一个接口只会逼出
 * 大量「这套 grammar 永远为 false」的 optional 字段，以及一堆「取不到就填 null」的
 * 无意义分支。这里**刻意**另起一套，字段按 ArkTS 真正能拿到的信息设计。
 *
 * ## 实测结论（本文件所有「实测」二字都指用 `web-tree-sitter@0.25.10` +
 * `media/tree-sitter-typescript.wasm`（tree-sitter-typescript@0.23.2）实际 dump 出来的）
 *
 * 1. **`struct` 关键字不被 TS grammar 识别**。`@Component struct Hello { … }` 的根节点是
 *    `program`，`hasError === true`，整段结构被吞进一个 `ERROR` 子树：
 *
 *    ```text
 *    (program (ERROR decorator: (decorator (identifier)) decorator: (decorator (identifier)) (ERROR
 *    (identifier) (identifier)) decorator: (decorator (identifier))) (labeled_statement label:
 *    (statement_identifier) body: (expression_statement (assignment_expression left: (identifier) right:
 *    (string (string_fragment))))) (ERROR decorator: (decorator (identifier))) (labeled_statement label:
 *    (statement_identifier) body: (expression_statement (identifier))) (expression_statement (call_expression
 *    function: (identifier) arguments: (arguments)) (MISSING ";")) (expression_statement (call_expression
 *    function: (member_expression object: (object (method_definition name: (property_identifier) parameters:
 *    (formal_parameters) body: (statement_block (expression_statement (call_expression function: (identifier)
 *    arguments: (arguments (member_expression object: (this) property: (property_identifier))))))) (MISSING
 *    "}")) property: (property_identifier)) arguments: (arguments (number)))) (ERROR decorator: (decorator
 *    (identifier)) (identifier) (parenthesized_expression (identifier) type: (type_annotation
 *    (predefined_type)))) (expression_statement (call_expression function: (identifier) arguments: (arguments
 *    (identifier)))) (ERROR))
 *    ```
 *
 *    （即 `STRUCT_SAMPLE` 的 `rootNode.toString()`，**只按空格折行，一个节点都没删**。
 *    同一份原文也贴在 `test/unit/parse/arkts.test.ts` 第 84 行起。）
 *
 *    读法：装饰器还认得（`decorator` 节点），`struct` 与组件名退化成两个并排的
 *    `identifier`（文字分别是 `struct` / `Hello`），`{` 变成一个裸 token，随后 `@State`
 *    被认成另一个 `decorator`，`message: string = 'Hello'` 被认成 `labeled_statement`
 *    （`message:` 是 label）。**`struct` 本身与它的成员属性全部不成符号**。
 * 2. **`build()` 也不是方法**。`build() { Row() { … } }` 里 `build()` 落成
 *    `expression_statement(call_expression)`，紧随其后的 `{ … }` 是**另一个**
 *    `expression_statement(object(…))`。也就是说 ArkTS 的 `build()` 在 TS grammar
 *    眼里就是一个「函数调用 + 对象字面量」，与 `foo() { … }` 无差别。
 * 3. **ArkUI 的链式调用会被认成方法节点，实测有四种形态**（细节见
 *    `isDslChainMethod()`）：`Row() { … }` 是父节点为 `object` 的
 *    `method_definition`；`.height(200)` 这种紧跟的写法是父节点为 `ERROR` 的
 *    `method_signature`；在 `class_body` 里则各自挂在 `object` / `ERROR` / `.` 前兄弟
 *    之下，而 `Column() { … }.height(200)` 收尾时还会变成 `class_body` 的**直接
 *    子节点** `method_signature`、前面跟一个内容为 `.` 的 `ERROR`。
 *    若不拦，悬停在任意 ArkUI 组件行上都会返回一个假的「方法」符号——真实语料
 *    （400 个 `.ets`）上第一版判据漏了 `ERROR` 父节点这一种，抓出 424 处假符号。
 * 4. **类上的装饰器会把 `class_declaration` 的起始行拉到装饰器行**：实测
 *    `@Entry\n@Component\nclass Foo { … }` 的 `class_declaration` 节点
 *    `startPosition = (0,0)`（第 1 行的 `@Entry`），名字 `Foo` 在 `(2,6)`。
 *    本模块**不**沿用节点起始行：`startLine` 与 `signature` 都跳过前导
 *    `decorator` 子节点（`declarationStart()`），否则「符号首行」与「签名首行」
 *    会是两个不同的数字，而截断档位（04 §4.3 的 80/200/500 行阈值）是按
 *    `endLine - startLine` 算的，把装饰器算进去会系统性偏大。
 * 5. **`.tsx` 的 JSX 不被 typescript grammar 支持**。用 `tree-sitter-typescript.wasm`
 *    解析 `<div className="x">{name}</div>` 实测 `hasError === true`，整段退化成
 *    `type_assertion` + `binary_expression`。本仓库的 `treesitter.ts` 对 `.tsx`
 *    没有单独加载 `tree-sitter-tsx.wasm`（`langFromPath` 也不认 `.tsx`），所以
 *    `.tsx` 在本模块里按 `.ts` 的规则尽力而为，**JSX 部分不可靠**——已在
 *    `arktsLangFromPath()` 的注释里声明。
 *
 * ## 文本兜底（`struct`）的边界
 *
 * 因为上面第 1–2 条，`struct` 与 `build()` 只能按文本补。兜底的范围**刻意收窄**：
 * - 只认「结构体头」`struct NAME {` 及其 `{` 配对的整段；不认嵌套 struct；
 * - 只认**花括号深度 1** 的成员（方法 / 带类型标注的属性），深度 ≥ 2 的一律不认——
 *   `build()` 里的 `Row() {}` / `.width(100)` 都落在深度 ≥ 2，所以不会凭空变成符号；
 * - 单行声明（跨行签名只取首行），多行参数列表会被截断——这是文本兜底的固有限制，
 *   不是 bug；`degradations` 里会写明「未经类型检查」。
 *
 * 本文件属于 `src/core/**`：**禁止** import `vscode`；`web-tree-sitter` 只允许
 * `import type`（D5，`test/unit/architecture.test.ts` 会扫）。
 */

import type { Node } from 'web-tree-sitter';

/** ArkTS 解析档位。对应 04 §5.8 的降级链，但本模块只实现 'tree-sitter' 与 'none' 两档。 */
export type ArktsMode = 'tree-sitter' | 'none';

/**
 * 归一化后的 ArkTS 符号种类。
 *
 * 与 `SymbolKind`（02 §1.10 的 13 个标签）**故意不同**：这里多出 `struct` /
 * `interface` / `type-alias` 三个 ArkTS/TS 特有的概念，而 `SymbolKind` 里没有
 * `interface`、`type alias` 只能借 `typedef`。保留富信息、在
 * `toArktsContextShape()` 里做一次显式映射，比一开始就压扁成 `unknown` 好——
 * 映射是**有据可查的一次转换**，压扁是**信息丢失**。
 */
export type ArktsKindTag =
  | 'function'
  | 'method'
  | 'class'
  | 'struct'
  | 'interface'
  | 'enum'
  | 'property'
  | 'const'
  | 'type-alias'
  | 'unknown';

/**
 * ArkTS/TS 的原始符号。
 *
 * 刻意与 `cpp.ts` 的 `RawSymbol` 分开定义：两套 grammar 的节点类型完全不同
 * （TS 有 `class_declaration` / `method_definition` / `public_field_definition` /
 * `decorator`，C++ 一个都没有），共用一个接口只会逼出大量 optional 字段。
 */
export interface ArktsRawSymbol {
  name: string;
  /** 归一化后的种类 */
  kindTag: ArktsKindTag;
  /**
   * 原始节点类型（诊断用，如 `'method_definition'`）。
   *
   * 文本兜底产出的符号没有 AST 节点，用下面三个固定串标记来源：
   * `'text:struct'` / `'text:method'` / `'text:property'`。看到 `text:` 前缀就说明
   * 这条结果**没有经过 grammar**，调用方应保留降级说明。
   */
  nodeType: string;
  /** 起止行，1-based，闭区间 —— 与 cpp.ts 的 RawSymbol 口径一致 */
  startLine: number;
  endLine: number;
  /** 签名文本（已含修饰符与返回类型标注；AST 能读到多少写多少） */
  signature: string;
  /** 函数/方法体文本；非函数符号为 null */
  body: string | null;
  /** 所属 struct/class/interface 名；顶层为 null */
  enclosing: string | null;
  /** 装饰器名列表，按出现顺序（如 ['Component','State']） */
  decorators: string[];
  /** 该符号是否带显式类型标注（04 §5.4：属性 88.4% / 参数 85.8% / 返回值仅 37%） */
  hasTypeAnnotation: boolean;
}

/** ArkTS 一次提取的完整结果。 */
export interface ArktsExtraction {
  mode: ArktsMode;
  symbol: ArktsRawSymbol | null;
  /** 降级说明，直接进 prompt 与 hover 卡片（04 §5.8 L2：「必须标注『未经类型检查』」） */
  degradations: string[];
}

// ---------------------------------------------------------------------------
// 降级说明的固定措辞（测试逐句断言，改字必须有理由）
// ---------------------------------------------------------------------------

/** 恒有的标注：05 §M5 明写「ArkTS 支持为尽力而为」。 */
const NOTE_BEST_EFFORT = 'ArkTS 支持为尽力而为，无符号服务（04 §5.1）';

/** `struct` 走了文本兜底时的说明。 */
const NOTE_STRUCT_FALLBACK =
  '`struct` 关键字不被 TS grammar 识别，已按文本兜底，未经类型检查（04 §5.8 L3）';

/** 签名过短 / 缺失时的说明。 */
const NOTE_SIGNATURE_UNCERTAIN = '签名由 AST 推断，未经类型检查（04 §5.8 L2）';

/** L3 永远置灰（01 §6.5）。 */
const NOTE_CALLERS_DISABLED = '当前语言暂不支持调用关系（01 §6.5）';

/** tree-sitter 档彻底不可用时的说明。 */
const NOTE_NO_SYNTAX =
  'tree-sitter 语法不可用，ArkTS 降级链已到最后一档，仅能按文本识别符号名（04 §5.8 L4）';

/**
 * 签名「过短」的阈值（字符数）。
 *
 * `foo()` 是 5 个字符、`build()` 是 7 个——这类签名不含参数与返回类型，模型的
 * 可用信息几乎为零，所以要额外标注「由 AST 推断」。12 是取「`name(): void` 再加
 * 一个短参数名」的量级，不是统计出来的最优值（04 没有给这个阈值）。
 */
const MIN_RELIABLE_SIGNATURE_CHARS = 12;

/** 文本兜底符号的 nodeType 前缀。 */
const TEXT_NODE_PREFIX = 'text:';

// ---------------------------------------------------------------------------
// 节点类型集合（全部来自实测 dump，不是照 C++ 猜的）
// ---------------------------------------------------------------------------

/**
 * 类作用域节点。
 *
 * `interface_declaration` 归在这里：它的方法（`method_signature`）与字段语义上都是
 * 「某类型必须实现的成员」，按类作用域处理才能让 kindTag 落在 `method` / `property`。
 *
 * `class` 是**类表达式**（`const X = class Inner { … }`），它也有 `class_body`，
 * 成员仍是方法，所以一并算类作用域。
 */
const CLASS_LIKE_TYPES: ReadonlySet<string> = new Set([
  'class_declaration',
  'abstract_class_declaration',
  'interface_declaration',
  'class',
]);

/** 方法节点：有体（`method_definition`）与无体（接口/抽象类里的签名）两类。 */
const METHOD_TYPES: ReadonlySet<string> = new Set([
  'method_definition',
  'abstract_method_signature',
  'method_signature',
]);

/**
 * 字段 / 属性节点：类体、接口体。
 *
 * **实测没有 `abstract_property_signature` 这个节点**（`node-types.json` 里 0 命中）：
 * `abstract x: number;` 与 `protected y?: string;` 都落成 `public_field_definition`
 * （前者不带 `accessibility_modifier`，后者带）。所以只收这两种；写成第三种也不会
 * 命中，只会让后来的人以为 grammar 支持它。
 */
const FIELD_TYPES: ReadonlySet<string> = new Set([
  'public_field_definition',
  'property_signature',
]);

/** 自由函数节点：`function f() {}` / `declare function f(): void;`。 */
const FUNCTION_TYPES: ReadonlySet<string> = new Set([
  'function_declaration',
  'generator_function_declaration',
  'function_signature',
]);

/** 可具名符号的全部节点类型（上溯与按名查找共用）。 */
const NAMEABLE_TYPES: ReadonlySet<string> = new Set([
  ...CLASS_LIKE_TYPES,
  ...METHOD_TYPES,
  ...FIELD_TYPES,
  ...FUNCTION_TYPES,
  'enum_declaration',
  'type_alias_declaration',
  'variable_declarator',
]);

/** 函数体节点。 */
const BLOCK_TYPES: ReadonlySet<string> = new Set(['statement_block']);

/** 只是「包裹」一层声明、自身不可具名的节点。 */
const DECLARATION_WRAPPER_TYPES: ReadonlySet<string> = new Set([
  'export_statement',
  'ambient_declaration',
  'lexical_declaration',
  'variable_declaration',
]);

// ---------------------------------------------------------------------------
// 通用小工具
// ---------------------------------------------------------------------------

/** 剥块注释（与 cpp.ts 同口径：只剥块注释，行注释与字面量交给上游 normalize）。 */
const BLOCK_COMMENT_RE = /\/\*[\s\S]*?\*\//g;

/** 把一段签名文本剥块注释、折叠连续空格与制表符（不动换行）。 */
function stripBlockComments(text: string): string {
  return text.replace(BLOCK_COMMENT_RE, ' ').replace(/[ \t]{2,}/g, ' ').trim();
}

/** 取文件名扩展名（小写，含点）；没有扩展名返回空串。 */
function extensionOf(relPath: string): string {
  const lastSlash = Math.max(relPath.lastIndexOf('/'), relPath.lastIndexOf('\\'));
  const base = relPath.slice(lastSlash + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot).toLowerCase();
}

/**
 * 第 `row`（0-based）行的第一个非空白字符列号；整行空白 / 越界时返回 0。
 *
 * 与 `cpp.ts` 同口径：用行首非空白字符（一个真实 token）而不是列 0，
 * 否则会落进上一行的缩进间隙、被外层容器节点吞掉。
 */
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

/** 1-based 的节点末行；节点正好在行首结束（`endPosition.column === 0`）时回退一行。 */
function endLineOf(node: Node): number {
  const end = node.endPosition;
  if (end.column === 0 && end.row > node.startPosition.row) return end.row;
  return end.row + 1;
}

// ---------------------------------------------------------------------------
// AST 层：名字 / 种类 / 作用域 / 装饰器
// ---------------------------------------------------------------------------

/**
 * 取节点的裸名。
 *
 * 实测的不同形态：
 * - `identifier` / `type_identifier` / `property_identifier`：文本即名字；
 * - `string`（`declare module "mymod"`）：取 `string_fragment`；
 * - `nested_identifier`（`namespace A.B`）：取完整文本 `A.B`；
 * - 解构声明（`const { a } = …`）：没有单一名字，返回 `null`。
 */
function nameOf(node: Node): string | null {
  const nameNode = node.childForFieldName('name');
  if (nameNode === null) return null;
  switch (nameNode.type) {
    case 'identifier':
    case 'type_identifier':
    case 'property_identifier':
    case 'private_property_identifier':
      return nameNode.text;
    case 'string': {
      const frag = nameNode.namedChildren.find(
        (c): c is Node => c !== null && c.type === 'string_fragment',
      );
      return frag === undefined ? nameNode.text.replace(/^['"]|['"]$/g, '') : frag.text;
    }
    case 'nested_identifier': {
      const parts = nameNode.text.split('.');
      const last = parts[parts.length - 1];
      return last === undefined ? null : last;
    }
    case 'object_pattern':
    case 'array_pattern':
      return null;
    default:
      return nameNode.text;
  }
}

/**
 * 名字节点前面的「声明起始子节点」。
 *
 * 类上的装饰器会把 `class_declaration` 的 `startPosition` 拉到装饰器行（实测：
 * `@Entry\n@Component\nclass Foo {}` 的节点从 (0,0) 开始）。签名要的是
 * `class Foo {` 而不是 `@Entry @Component class Foo {`，startLine 也按同一口径，
 * 所以统一「跳过前导 `decorator` 子节点」，取第一个非装饰器子节点的起点。
 *
 * 没有子节点（理论上不会）时退回节点自身起点。
 */
/** 节点自身（不含装饰器）的第一个子节点起点。 */
function ownStart(node: Node): { index: number; row: number } {
  for (const child of node.children) {
    if (child === null) continue;
    if (child.type === 'decorator' || child.type === 'comment') continue;
    return { index: child.startIndex, row: child.startPosition.row };
  }
  return { index: node.startIndex, row: node.startPosition.row };
}

/**
 * 「声明起点」：跳过前导装饰器，并穿透 `export` / `declare` / `const` 这类包裹层。
 *
 * 为什么穿透包裹层：`export default class Foo` 的 `class_declaration` 节点从
 * `class` 关键字开始，直接切会把 `export default` 丢掉；而 04 §2.2.4 的签名口径是
 * 「定义首字符到 body `{` 之前」，「定义」包含导出修饰。`const x = 1` 的
 * `variable_declarator` 同理（否则签名只有 `x = 1`，看不出是 const）。
 */
function declarationStart(node: Node): { index: number; row: number } {
  let best = ownStart(node);
  let parent = node.parent;
  while (parent !== null && DECLARATION_WRAPPER_TYPES.has(parent.type)) {
    const candidate = ownStart(parent);
    if (candidate.index < best.index) best = candidate;
    parent = parent.parent;
  }
  return best;
}

/** 取节点上的「返回类型标注」或「字段类型标注」是否存在。 */
function hasTypeNode(node: Node): boolean {
  if (node.childForFieldName('type') !== null) return true;
  if (node.childForFieldName('return_type') !== null) return true;
  return false;
}

/**
 * 参数列表里是否有任一参数带类型标注（04 §5.4 实测参数标注率 85.8%）。
 *
 * 只看 `formal_parameters` 的**直接子节点**：`required_parameter` /
 * `optional_parameter` 的 `type` 字段存在即算。
 */
function hasTypedParameter(node: Node): boolean {
  const params = node.childForFieldName('parameters');
  if (params === null) return false;
  for (const child of params.namedChildren) {
    if (child === null) continue;
    if (child.childForFieldName('type') !== null) return true;
  }
  return false;
}

/**
 * 装饰器名：`@Component` → `Component`，`@Link(watch: 'x')` → `Link`，
 * `@Extend(Text)` → `Extend`。
 *
 * 只取 `@` 后的第一个标识符段：括号里的是装饰器参数（ArkTS 的 `@Link` 用字符串
 * 字面量当参数），不属于名字。
 */
function decoratorName(node: Node): string | null {
  const text = node.text;
  const m = /^@\s*([A-Za-z_$][\w$]*)/.exec(text);
  return m === null ? null : (m[1] ?? null);
}

/** 相邻的注释与装饰器可以跨过；恢复节点必须完整地由装饰器组成。 */
function decoratorTrivia(node: Node): Node[] | null {
  if (node.type === 'comment') return [];
  if (node.type === 'decorator' && !node.hasError) return [node];
  if (node.type !== 'ERROR') return null;
  const decorators: Node[] = [];
  for (const child of node.children) {
    if (child?.type === 'comment') continue;
    if (child?.type !== 'decorator' || child.hasError) return null;
    decorators.push(child);
  }
  return decorators.length > 0 ? decorators : null;
}

/**
 * 收集一个符号的装饰器（按出现顺序、去重）。
 *
 * 三个来源（全部实测过）：
 * 1. 自己的 `decorator` **子节点**：`public_field_definition` / `class_declaration` /
 *    `export_statement`（`@Component export default class` 时装饰器挂在导出语句上）；
 * 2. 前一个**具名兄弟**是 `decorator`：类体里 `@Builder\nmake() {}` 的 `@Builder`
 *    与 `method_definition` 是 `class_body` 下的两个平级节点；
 * 3. 向上到 `export_statement` 时，它的 `decorator` 字段（同第 1 条，只是层级不同）。
 *
 * 用 `startIndex` 排序，保证与源码出现顺序一致。
 */
function decoratorsOf(node: Node): string[] {
  const nodes: Node[] = [];
  const pushFrom = (owner: Node): void => {
    for (const dec of owner.childrenForFieldName('decorator')) {
      if (dec !== null) nodes.push(dec);
    }
  };

  let owner = node;
  pushFrom(owner);
  while (owner.parent !== null && DECLARATION_WRAPPER_TYPES.has(owner.parent.type)) {
    owner = owner.parent;
    pushFrom(owner);
  }
  for (let sibling = owner.previousSibling; sibling !== null; sibling = sibling.previousSibling) {
    const group = decoratorTrivia(sibling);
    if (group === null) break;
    nodes.push(...group);
  }

  nodes.sort((a, b) => a.startIndex - b.startIndex);
  const names: string[] = [];
  for (const dec of nodes) {
    const name = decoratorName(dec);
    if (name !== null && !names.includes(name)) names.push(name);
  }
  return names;
}

/**
 * 所属 struct/class/interface 名（最近的一个类作用域祖先）；顶层返回 `null`。
 *
 * 只沿祖先链走「包含目标的那条路径」，不会带进同级无关容器（与 04 §6.3.3 同口径）。
 */
function enclosingOf(node: Node): string | null {
  let cur: Node | null = node.parent;
  while (cur !== null) {
    if (CLASS_LIKE_TYPES.has(cur.type)) {
      const name = nameOf(cur);
      if (name !== null) return name;
    }
    cur = cur.parent;
  }
  return null;
}

/**
 * 方法节点是否是 **ArkUI DSL 的链式调用假方法**（`Row() {}` / `.height(200)`）。
 *
 * 实测两种形态，**它们都挂在 `class_body` 下**，所以「父节点不是 class_body 就排除」
 * 这条判据是错的（第一版就这么写的，测试立刻打出来了）：
 *
 * 1. `Row() { ... }.width(100)`：
 *
 *    ```text
 *    (statement_block
 *      (expression_statement (call_expression function: (identifier)))
 *      (expression_statement (call_expression function: (member_expression
 *        object: (object (method_definition name: (property_identifier) …))
 *        property: (property_identifier)))))
 *    ```
 *
 *    父节点是 `object`（对象字面量），**不是** `class_body`。
 * 2. `Column() { ... }.height(200)`：整条链以 `.height(` 收尾，grammar 把它判成
 *    **`class_body` 的直接子节点** `method_signature`，前一个兄弟是一个内容为 `.`
 *    的 `ERROR` 节点：
 *
 *    ```text
 *    (class_body
 *      (method_definition name: (property_identifier) …)
 *      (ERROR ".") (method_signature name: (property_identifier)
 *                     parameters: (formal_parameters (ERROR (number)))))
 *    ```
 *
 * 真实 .ets 语料（400 个文件）里还实测到第三种和第四种：`Row() { … }` 出现在
 * `build()` 的 `statement_block` 里时，grammar 把整段 `Row() { … }` 包进一个
 * **`ERROR`**（父节点是 `ERROR` 的 `method_definition`）；`Column() {…}.width(…)`
 * 与其后的语句连在一起时也一样。它们和前两种是同一件事——ArkUI DSL。
 *
 * 因此判据是**三条并集**：
 * - 父节点是 `object`（对象字面量）或 `ERROR`（DSL 被 grammar 打散）；
 * - **前一个兄弟是 `.` 或一个以 `.` 开头的 `ERROR`**（链式调用的接点）。
 *
 * 第三条的依据是「方法定义的前一个兄弟绝不可能是 `.`」——类里上一个成员之后跟
 * 的是 `;` / `}`，接口里是 `;` / `}`。唯一的反例是一份类体本身就被打散的坏文件，
 * 那种情况下 `confidence` 会由接线层按 ERROR 范围降为 `low`（04 §8.2 字段 16），
 * 也正是降级说明存在的原因——**不要把这里改成「父节点必须是 class_body」**：
 * 那会把 `Row() {…}` 在 `statement_block` 里的真方法形态重新放出来（第一版就是
 * 这么写的，真实语料上抓出 424 处假符号）。
 *
 * 为什么必须排除：若把 `Row` / `height` 当成方法返回，悬停在任意 ArkUI 组件行上
 * 都会得到「一个叫 Row 的方法」这种误导性结果，而它实际上是一个 DSL 调用。
 * 这正是任务书「链式调用不能识别成方法定义」的落点。
 */
function isDslChainMethod(node: Node): boolean {
  if (!METHOD_TYPES.has(node.type)) return false;
  const parent = node.parent;
  if (parent !== null && (parent.type === 'object' || parent.type === 'ERROR')) return true;
  const prev = node.previousSibling;
  if (prev === null) return false;
  if (prev.type === '.') return true;
  return prev.type === 'ERROR' && prev.text.replace(/\s/g, '').startsWith('.');
}

/** 节点能否作为符号返回（可具名且不是 DSL 链式调用的假方法）。 */
function isArktsSymbolNode(node: Node): boolean {
  if (!NAMEABLE_TYPES.has(node.type)) {
    // `enum E { A }` 的无值成员是裸 `property_identifier`（父节点 `enum_body`），
    // 但本模块不把枚举成员列为符号（enclosing 只记类/接口/struct，枚举成员没有
    // 可用信息），所以这里不放行。
    return false;
  }
  if (isDslChainMethod(node)) return false;
  return true;
}

/**
 * 是否在函数体内部（局部声明判定用）。
 *
 * 只给 `variable_declarator` 用：04 §1.5.3 的语义是「悬停在函数体里的一行时，
 * 往上找所在函数」，不把**局部变量**当目标。类 / 接口 / 方法**嵌套**在函数体里
 * 仍是真的声明（`class A { f() { class B { g() {} } } }` 的 `B::g` 是符号，
 * 与 cpp.ts 对嵌套类的处理一致），所以不在这里排除。
 */
function isLocalDeclaration(node: Node): boolean {
  if (node.type !== 'variable_declarator') return false;
  let cur: Node | null = node.parent;
  while (cur !== null) {
    if (
      BLOCK_TYPES.has(cur.type) ||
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

// ---------------------------------------------------------------------------
// 文本兜底层：`struct` 与它的成员
// ---------------------------------------------------------------------------

/** 遮盖字符串内容、模板内容、行注释和块注释（长度与换行保持不变）。
 *
 * 只给「数花括号 / 找关键字」用：`{` 出现在字符串（`Text('{')`）或注释里时不能被
 * 当成块。长度不变是硬约束——所有偏移都要对得上原始 `source`。
 *
 * 不处理正则字面量（`/}/` 会被当成块），这是已知且可接受的简化：ArkTS 源码里
 * 裸正则出现在结构体成员位置的概率可以忽略，误判的后果只是文本兜底多切/少切
 * 一段，而兜底本身已经在 `degradations` 里声明了「未经类型检查」。
 */
function maskStringsAndComments(source: string): string {
  const out: string[] = [];
  let i = 0;
  const n = source.length;
  const blank = (ch: string): string => (ch === '\n' || ch === '\r' ? ch : ' ');
  while (i < n) {
    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : '';
    if (ch === '/' && next === '/') {
      while (i < n && source[i] !== '\n') {
        out.push(blank(source[i] ?? ''));
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out.push(' ');
      out.push(' ');
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        out.push(blank(source[i] ?? ''));
        i++;
      }
      // 闭合的 `*/`
      for (const c of source.slice(i, i + 2)) out.push(blank(c));
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      // 字符串是代码；保留开引号，避免跨过独立字符串语句把装饰器挂到下一声明。
      out.push(ch);
      i++;
      while (i < n) {
        const c = source[i] ?? '';
        if (c === '\\') {
          out.push(blank(c));
          if (i + 1 < n) out.push(blank(source[i + 1] ?? ''));
          i += 2;
          continue;
        }
        if (c === quote) {
          out.push(' ');
          i++;
          break;
        }
        out.push(blank(c));
        i++;
      }
      continue;
    }
    out.push(ch ?? '');
    i++;
  }
  return out.join('');
}

/** 从 `open`（指向 `{`）找配对的 `}`；找不到返回 -1。入参必须是 mask 后的文本。 */
function matchBrace(masked: string, open: number): number {
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    const ch = masked[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 行号（1-based）→ 该行首字符的偏移。`lineStartOffsets` 见 `buildLineIndex()`。 */
function buildLineIndex(source: string): number[] {
  const offsets = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\n') offsets.push(i + 1);
  }
  return offsets;
}

/** 偏移 → 1-based 行号（用行首偏移表二分）。 */
function lineOfOffset(lineStarts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const start = lineStarts[mid];
    if (start === undefined || start > offset) hi = mid - 1;
    else lo = mid;
  }
  return lo + 1;
}

/** 一个用文本识别出来的 `struct` 区域。 */
interface TextStruct {
  name: string;
  /** 1-based 的头部行（`struct` 关键字所在行）。 */
  headerLine: number;
  /** 单独占行的装饰器位置；声明起始行仍指向 struct 本身。 */
  decoratorLines: number[];
  /** 1-based 结束行（配对 `}` 所在行）。 */
  endLine: number;
  /** 头部签名（`struct Foo extends Bar` 这一行的折叠文本）。 */
  headerSignature: string;
  /** `{` 的偏移。 */
  openOffset: number;
  /** 头部装饰器（按出现顺序）。 */
  decorators: string[];
}

/** 按行识别普通、具名导出和默认导出的 struct 声明。 */
const STRUCT_HEAD_RE = /^[ \t]*(?:export[ \t]+(?:default[ \t]+)?)?struct[ \t]+([A-Za-z_$][\w$]*)/;
/** 行首装饰器（`@Entry` / `@Component` / `@Some(x)`）。 */
const DECORATOR_LINE_RE = /^[ \t]*@([A-Za-z_$][\w$]*)/;

/**
 * 扫出所有 `struct NAME { … }` 区域（只扫**顶层**，不支持嵌套 struct）。
 *
 * 为什么按文本扫：实测 TS grammar 把 `struct` 整个吞成 `ERROR`（见文件头第 1 条），
 * AST 里根本没有这个节点，只能从文本补。为什么不用「正则匹配到行尾」了事：
 * `struct` 的 `{` 可能在下一行，且成员体里一定还有 `{`，必须做配对。
 *
 * 已经被前一个 struct 覆盖的行直接跳过（`openOffset`/`closeOffset` 区间裁剪）。
 */
function scanStructs(source: string, masked: string, lineStarts: readonly number[]): TextStruct[] {
  const lines = masked.split('\n');
  const structs: TextStruct[] = [];
  let coveredUntil = -1;
  for (let row = 0; row < lines.length; row++) {
    const line = lines[row] ?? '';
    const m = STRUCT_HEAD_RE.exec(line);
    if (m === null) continue;
    const lineOffset = lineStarts[row];
    if (lineOffset === undefined || lineOffset <= coveredUntil) continue;
    const name = m[1];
    if (name === undefined) continue;

    const openInLine = line.indexOf('{', m[0].length);
    const openOffset = openInLine >= 0 ? lineOffset + openInLine : masked.indexOf('{', lineOffset + m[0].length);
    if (openOffset < 0) continue;
    const closeOffset = matchBrace(masked, openOffset);
    if (closeOffset < 0) continue;

    // 头部装饰器：向上收集连续的行首装饰器行。
    const decorators: string[] = [];
    const decoratorLines: number[] = [];
    for (let r = row - 1; r >= 0; r--) {
      const prev = lines[r] ?? '';
      if (prev.trim() === '') continue;
      if (!isDecoratorLine(prev)) break;
      decorators.unshift(...decoratorsOnLine(prev));
      decoratorLines.push(r + 1);
    }

    const headerEnd = lineStarts[row + 1] === undefined ? source.length : (lineStarts[row + 1] ?? 0) - 1;
    structs.push({
      name,
      headerLine: row + 1,
      decoratorLines,
      endLine: lineOfOffset(lineStarts, closeOffset),
      headerSignature: collapseWhitespace(source.slice(lineOffset, headerEnd)),
      openOffset,
      decorators,
    });
    coveredUntil = closeOffset;
  }
  return structs;
}


/** 文本识别出来的成员。 */
interface TextMember {
  name: string;
  kind: 'method' | 'property';
  decoratorLines: number[];
  startLine: number;
  endLine: number;
  signature: string;
  body: string | null;
  decorators: string[];
  hasTypeAnnotation: boolean;
}

/** 成员行（mask 后，深度 1）的形态：`name(` 是方法，`name:` / `name?:` 是属性。 */
const MEMBER_METHOD_RE = /^([A-Za-z_$][\w$]*)[ \t]*[(<]/;
const MEMBER_PROPERTY_RE = /^([A-Za-z_$][\w$]*)[ \t]*\??[ \t]*:/;

/** 一行里的 `@xxx` 装饰器（成员头部的装饰器可能和方法写在同一行）。 */
function decoratorsOnLine(line: string): string[] {
  const names: string[] = [];
  for (const m of line.matchAll(/@([A-Za-z_$][\w$]*)/g)) {
    const name = m[1];
    if (name !== undefined) names.push(name);
  }
  return names;
}

/** 去掉行首的 `@xxx(...)` 装饰器，返回剩下的部分（用作成员头匹配）。 */
function stripLeadingDecorators(line: string): string {
  let rest = line;
  for (;;) {
    const prefix = /^[ \t]*@[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*[ \t]*/.exec(rest);
    if (prefix === null) return rest;
    let end = prefix[0].length;
    if (rest[end] === '(') {
      let depth = 0;
      do {
        if (rest[end] === '(') depth++;
        if (rest[end] === ')') depth--;
        end++;
      } while (end < rest.length && depth > 0);
      if (depth > 0) return rest;
    }
    rest = rest.slice(end).trimStart();
  }
}

function isDecoratorLine(line: string): boolean {
  return DECORATOR_LINE_RE.test(line) && stripLeadingDecorators(line).trim() === '';
}

/**
 * 去掉成员头前面的访问修饰符与 `readonly` / `static` / `async` 等前缀。
 *
 * 为什么要单独一步：`@State private v: string` 的成员名是 `v`，不是 `private`；
 * 不剥前缀时属性正则会在 `private v:` 上失配（`private` 后面是空格而不是 `:`），
 * 该行会被当成「非成员」而落到 struct 本身——实测就是这样。
 */
const MEMBER_MODIFIER_RE = /^(?:(?:public|private|protected|readonly|static|async|declare|override|get|set)[ \t]+)+/;

/** 剥掉成员头的修饰符前缀（保留缩进）。 */
function stripMemberModifiers(head: string): string {
  return head.replace(MEMBER_MODIFIER_RE, '');
}

/** 一行在「mask 后文本」里的大括号深度（行首时的深度，0 起）。 */
interface LineInfo {
  /** 0-based 行号 */
  row: number;
  /** 行首偏移 */
  start: number;
  /** 行尾偏移（不含换行符） */
  end: number;
  /** 行首的大括号深度 */
  depth: number;
}

/**
 * 逐行算出「行首深度」，并记录行边界偏移。
 *
 * 必须在 mask 后文本上算：`Text('{')` 或注释里的 `}` 若不屏蔽会直接打乱深度，
 * 让后续成员识别把 DSL 行当成深度 1。
 */
function analyzeLines(masked: string, lineStarts: readonly number[]): LineInfo[] {
  const lines: LineInfo[] = [];
  let depth = 0;
  for (let row = 0; row < lineStarts.length; row++) {
    const start = lineStarts[row] ?? 0;
    const nextStart = lineStarts[row + 1];
    const end = nextStart === undefined ? masked.length : nextStart - 1;
    lines.push({ row, start, end, depth });
    for (let i = start; i < end; i++) {
      const ch = masked[i];
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
    }
  }
  return lines;
}

/**
 * 在某个 struct 区域内，扫**花括号深度 1** 的成员。
 *
 * 深度 1 是这里的关键：`build() {` 本身就是深度 1；它体内的 `Row() { … }`
 * （深度 2）与 `.width(100)`（深度 2）都不会被看到。也就是说 ArkUI 的 DSL
 * **从结构上**就不可能变成符号，而不是靠某个黑名单挡掉的。
 *
 * 已知限制（写在这里，不假装没有）：
 * - 只认单行头部：跨行的参数列表（`foo(\n  a: number,\n)`）只能取到第一行的
 *   `foo(`，`signature` 会被截断。这是文本兜底的固有代价。
 * - 不识别 `get` / `set` 访问器与计算属性名（`[Symbol.iterator]()`）。
 * - `@Styles` 修饰的方法体是 `.width(10)` 这种伪体——它们仍按方法返回，因为从源码
 *   结构看它们确实是成员方法；`@Builder` 同理（任务要求 kindTag 为 `'method'`）。
 */
function scanMembers(
  source: string,
  masked: string,
  lineStarts: readonly number[],
  lines: readonly LineInfo[],
  region: TextStruct,
): TextMember[] {
  const members: TextMember[] = [];
  const regionEndRow = region.endLine - 1;
  // **从 `{` 所在行开始扫**，不是从文件第 1 行开始。这个区间裁剪不是优化：多 struct
  // 文件里，前一个 struct 的成员同样是深度 1，从第 1 行扫会把它们算成后一个 struct
  // 的成员（实测：两个 struct 时 `x` 会同时挂到 A 与 B 上，按名查找就会挑错）。
  const regionStartRow = lineOfOffset(lineStarts, region.openOffset) - 1;
  let pendingDecorators: string[] = [];
  let pendingLines: number[] = [];

  let row = regionStartRow;
  while (row <= regionEndRow) {
    const info = lines[row];
    if (info === undefined) break;
    // 区域内的深度 1 = struct 的直接成员。struct 头部行本身的深度是 0，
    // 成员方法体内的行是 2 起——两头都自然排除。
    if (info.depth !== 1) {
      row++;
      continue;
    }

    const lineText = masked.slice(info.start, info.end);
    if (lineText.trim() === '') {
      row++;
      continue;
    }
    // 单独的装饰器行：挂起，等它修饰的成员。
    if (isDecoratorLine(lineText)) {
      pendingLines.push(row + 1);
      pendingDecorators.push(...decoratorsOnLine(lineText));
      row++;
      continue;
    }

    const head = stripLeadingDecorators(lineText);
    const ownDecorators = decoratorsOnLine(lineText.slice(0, lineText.length - head.length));
    const decorators = [...pendingDecorators, ...ownDecorators];
    const decoratorLines = pendingLines;
    pendingDecorators = [];
    pendingLines = [];

    const indent = head.length - head.trimStart().length;
    const headColumn = info.start + (lineText.length - head.length) + indent;

    const memberHead = stripMemberModifiers(head.trimStart());
    const methodMatch = MEMBER_METHOD_RE.exec(memberHead);
    if (methodMatch !== null) {
      const name = methodMatch[1];
      if (name === undefined) {
        row++;
        continue;
      }
      // 方法的 `{` 可能不在头部这一行（Allman 风格），从头部往后找第一个 `{`。
      // 找到的若超过 struct 自己的 `}`，说明这一行是 `@Styles` 之类的伪成员体或
      // 头部本身没闭合——配对结果不可信，**宁可放弃**（不猜）。
      const openOffset = masked.indexOf('{', headColumn);
      const closeOffset = openOffset < 0 ? -1 : matchBrace(masked, openOffset);
      const endRow = closeOffset < 0 ? -1 : lineOfOffset(lineStarts, closeOffset) - 1;
      // `endRow <= regionEndRow`：方法体不能跑出 struct 区域。配对越界说明这一行
      // 是伪成员体（`@Styles` 的 `.width(10)`）或头部本身没闭合，**宁可放弃不猜**。
      if (openOffset >= 0 && closeOffset > 0 && endRow >= 0 && endRow <= regionEndRow) {
        const signature = collapseWhitespace(source.slice(headColumn, openOffset));
        const body = source.slice(openOffset + 1, closeOffset);
        members.push({
          name,
          kind: 'method',
          decoratorLines,
          startLine: info.row + 1,
          endLine: endRow + 1,
          signature,
          body,
          decorators,
          hasTypeAnnotation: hasMethodTypeAnnotation(signature),
        });
        row = endRow + 1;
        continue;
      }
      row++;
      continue;
    }

    const propMatch = MEMBER_PROPERTY_RE.exec(memberHead);
    if (propMatch !== null) {
      const name = propMatch[1];
      if (name === undefined) {
        row++;
        continue;
      }
      const signature = collapseWhitespace(
        source.slice(headColumn, info.end).replace(/[;,]?[ \t]*$/, ''),
      );
      members.push({
        name,
        kind: 'property',
        decoratorLines,
        startLine: info.row + 1,
        endLine: info.row + 1,
        signature,
        body: null,
        decorators,
        // 属性走到这里，本身就说明它在 `:` 前面有名字——类型标注一定存在。
        hasTypeAnnotation: true,
      });
      row++;
      continue;
    }

    row++;
  }
  return members;
}

/** 把空白（含换行）折叠成一个空格并 trim（文本兜底的签名只给单行）。 */
function collapseWhitespace(text: string): string {
  return stripBlockComments(text).replace(/\s+/g, ' ').trim();
}

/** 方法签名里是否带类型标注：返回类型（`) : T`）或任一参数带 `: T`。 */
function hasMethodTypeAnnotation(signature: string): boolean {
  const close = signature.lastIndexOf(')');
  if (close >= 0 && signature.slice(close + 1).includes(':')) return true;
  const open = signature.indexOf('(');
  if (open >= 0 && close > open) {
    return signature.slice(open + 1, close).includes(':');
  }
  return false;
}

// ---------------------------------------------------------------------------
// AST → ArktsRawSymbol
// ---------------------------------------------------------------------------

/**
 * 按节点类型判 kindTag。
 *
 * **不像 C++ 那样先看 declarator 里有没有 function_declarator**——TS 没有那种声明器
 * 形态，函数/方法/字段/变量是**不同的节点类型**，按类型直接映射即可。
 *
 * `method` vs `function` 的唯一判据是「祖先链里有没有类/接口」（与 cpp.ts 的
 * `inClassScope` 同口径）。`method_definition` 一定在类体里、`function_declaration`
 * 一定不在，所以两者天然互斥；这里仍统一按作用域判，避免两套逻辑漂移。
 */
function classifyNode(node: Node): ArktsKindTag {
  if (METHOD_TYPES.has(node.type)) return 'method';
  if (FUNCTION_TYPES.has(node.type)) return 'function';
  if (FIELD_TYPES.has(node.type)) return 'property';
  if (node.type === 'class_declaration' || node.type === 'abstract_class_declaration') {
    return 'class';
  }
  if (node.type === 'interface_declaration') return 'interface';
  if (node.type === 'enum_declaration') return 'enum';
  if (node.type === 'type_alias_declaration') return 'type-alias';
  if (node.type === 'variable_declarator') return 'const';
  // `class`（类表达式）在 `const X = class {…}` 里；它的名字取不到，走不到这里，
  // 但为了类型完备保留。
  return 'unknown';
}

/** 取函数/方法体（`statement_block`）的内部文本（不含花括号本身）。 */
function bodyOf(node: Node, source: string): string | null {
  const body = node.childForFieldName('body');
  if (body === null || !BLOCK_TYPES.has(body.type)) return null;
  const first = body.firstChild;
  const last = body.lastChild;
  if (first !== null && last !== null && first.type === '{' && last.type === '}') {
    return source.slice(first.endIndex, last.startIndex);
  }
  const text = body.text;
  return text.length >= 2 ? text.slice(1, text.length - 1) : '';
}

/**
 * 签名：从「声明首个子节点」到 `{`（或节点末尾）的原始文本，剥块注释后 trim。
 *
 * 两处都要解释：
 *
 * 1. **为什么从 `declarationStart()` 起而不是 `node.startIndex`**：类上的装饰器会把
 *    `class_declaration` 的起点拉到 `@Entry` 那一行（实测），从节点起点切会把装饰器
 *    一起塞进签名。
 * 2. **为什么没有 `body` 字段的节点也要找 `{`**：`const obj = { Row() {…} }` 的
 *    `variable_declarator` 没有 `body` 字段。实测取到节点末尾时签名是**整段对象
 *    字面量**（4 行，含 `Row()`）。04 §2.2.4 的口径是「定义首字符到 body `{` 之前」，
 *    所以这类节点也切到第一个 `{`。切点先用 `maskStringsAndComments()` 屏蔽字符串
 *    与注释再找（否则 `'{'` 字面量里的花括号会被当成块开始），**切片本身仍用原始
 *    `source`**——mask 只用于定位偏移。
 */
function signatureOf(node: Node, source: string): string {
  const start = declarationStart(node);
  const body = node.childForFieldName('body');
  let end: number;
  if (body !== null && body.firstChild !== null && body.firstChild.type === '{') {
    // 类体 / 接口体 / 枚举体 / 函数体：`{` 就是 body 的首个 token。
    end = body.firstChild.startIndex;
  } else if (body !== null && BLOCK_TYPES.has(body.type)) {
    end = body.startIndex;
  } else {
    end = node.endIndex;
    const raw = source.slice(start.index, end);
    const brace = maskStringsAndComments(raw).indexOf('{');
    if (brace >= 0) end = start.index + brace;
  }
  if (end <= start.index) return '';
  return stripBlockComments(source.slice(start.index, end));
}

/**
 * AST 节点转 `ArktsRawSymbol`（不可具名时返回 `null`）。
 *
 * **`startLine` 取 `declarationStart()` 的行而不是节点起始行**：这是本模块与
 * cpp.ts 唯一的口径差异。原因不是「想让行号好看」，而是：类上的装饰器会把节点
 * 起点拉到装饰器行（实测 `@Entry\n@Component\nclass Foo` 的节点从第 1 行开始），
 * 若 `startLine` 也取节点起点，`endLine - startLine` 会把两行装饰器算进「符号行数」，
 * 截断档位（04 §4.3 的 80/200/500 行阈值）与 `declFile` 的切片都会偏大。
 * `signature` 已经跳过装饰器，`startLine` 必须与它对齐，否则「签名首行」与
 * 「符号首行」是两个不同的数字，接线层拼 `start_line .. signature` 会错位。
 *
 * `endLine` 仍取节点末行（`endLineOf()`），保证覆盖完整结构。
 */
function toArktsRawSymbol(node: Node, source: string): ArktsRawSymbol | null {
  if (!isArktsSymbolNode(node)) return null;
  const name = nameOf(node);
  if (name === null || name === '') return null;

  const kindTag = classifyNode(node);
  const signature = signatureOf(node, source);
  const body = kindTag === 'method' || kindTag === 'function' ? bodyOf(node, source) : null;

  return {
    name,
    kindTag,
    nodeType: node.type,
    startLine: declarationStart(node).row + 1,
    endLine: endLineOf(node),
    signature,
    body,
    enclosing: enclosingOf(node),
    decorators: decoratorsOf(node),
    hasTypeAnnotation: hasTypeNode(node) || hasTypedParameter(node),
  };
}

/** 只是包裹一层声明的节点（`export` / `declare` / `const` 容器）里第一个可具名子节点。 */
function firstNameableChild(node: Node): Node | null {
  const declaration = node.childForFieldName('declaration');
  if (declaration !== null && isArktsSymbolNode(declaration)) return declaration;
  for (const child of node.namedChildren) {
    if (child !== null && isArktsSymbolNode(child)) return child;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 文本兜底结果 → ArktsRawSymbol
// ---------------------------------------------------------------------------

/** `TextStruct` → `ArktsRawSymbol`。 */
function structToRawSymbol(struct: TextStruct): ArktsRawSymbol {
  return {
    name: struct.name,
    kindTag: 'struct',
    nodeType: `${TEXT_NODE_PREFIX}struct`,
    startLine: struct.headerLine,
    endLine: struct.endLine,
    signature: struct.headerSignature,
    body: null,
    enclosing: null,
    decorators: struct.decorators,
    // `struct X extends Y` 里的 `Y` 是基类，不是类型标注；struct 头部本身没有类型
    // 标注可言，恒 false。
    hasTypeAnnotation: false,
  };
}

/** `TextMember` → `ArktsRawSymbol`。 */
function memberToRawSymbol(member: TextMember): ArktsRawSymbol {
  return {
    name: member.name,
    kindTag: member.kind === 'method' ? 'method' : 'property',
    nodeType: `${TEXT_NODE_PREFIX}${member.kind}`,
    startLine: member.startLine,
    endLine: member.endLine,
    signature: member.signature,
    body: member.body,
    // 成员必然属于扫描它的那个 struct，enclosing 由调用方补。
    enclosing: null,
    decorators: member.decorators,
    hasTypeAnnotation: member.hasTypeAnnotation,
  };
}

// ---------------------------------------------------------------------------
// 一次提取的完整上下文（文本兜底需要，导出函数内部复用）
// ---------------------------------------------------------------------------

/**
 * 最近一次文本扫描的缓存（单条，按 source 值相等判断）。
 *
 * 为什么需要：`.ets` 文件里每一行 `struct` 区域都走不到 AST（grammar 不认 `struct`），
 * 每条都要做一次全文件扫描。实测 520 行文件单次 `findArktsSymbolAt` 约 **475µs**，
 * 而悬停一次就要命中一行，滚一遍文件就是几十次。单条缓存把这个成本摊成「每份
 * source 一次」——同一份 source 的多次查询（悬停同一文件的不同行、按行 + 按名）
 * 复用同一份扫描结果。
 *
 * 只留一条而不是 Map：编辑器里同时活跃的文件通常只有一两个，Map 会随会话无限增长；
 * 单条的最坏情况是两份文件交替查询时各扫一次，退化为无缓存，不会更差。
 */
let lastScan: { source: string; scan: TextScan } | null = null;

/** 文本兜底的一次扫描结果，供按行 / 按名两条路径共用。 */
interface TextScan {
  structs: TextStruct[];
  /** struct 名 → 成员列表（按 startLine 升序）。 */
  members: Map<string, TextMember[]>;
}

/**
 * 一次性完成文本层扫描（`struct` 区域 + 每个区域里的成员）。
 *
 * 为什么按「先 collect 再查」而不是「查到再扫」：`findArktsSymbolAt` 与
 * `findArktsSymbolByName` 都要在同一份文本上查，两次扫描会让 `struct` 区域与
 * 成员的判定顺序有机会漂移（一个按最近 struct、一个按第一个同名）。这里让
 * 扫描只有一份实现。
 */
function scanTextLayer(source: string): TextScan {
  if (lastScan !== null && lastScan.source === source) return lastScan.scan;
  const masked = maskStringsAndComments(source);
  const lineStarts = buildLineIndex(source);
  const lines = analyzeLines(masked, lineStarts);
  const structs = scanStructs(source, masked, lineStarts);
  const members = new Map<string, TextMember[]>();
  for (const struct of structs) {
    members.set(struct.name, scanMembers(source, masked, lineStarts, lines, struct));
  }
  const scan: TextScan = { structs, members };
  lastScan = { source, scan };
  return scan;
}

/** 行号是否落在闭区间 `[startLine, endLine]` 内。 */
function withinLines(line: number, startLine: number, endLine: number): boolean {
  return line >= startLine && line <= endLine;
}

/**
 * 文本兜底：找包含 `line` 的最内层成员，再退到 struct 本身。
 *
 * 「最内层」在文本层的语义是：成员区间是 struct 区间的真子集，所以先查成员、
 * 后查 struct 就等价于「取最内层」。
 */
function findTextSymbolAt(scan: TextScan, line: number): ArktsRawSymbol | null {
  for (const struct of scan.structs) {
    if (struct.decoratorLines.includes(line)) return structToRawSymbol(struct);
    if (!withinLines(line, struct.headerLine, struct.endLine)) continue;
    const members = scan.members.get(struct.name) ?? [];
    for (const member of members) {
      if (!member.decoratorLines.includes(line) && !withinLines(line, member.startLine, member.endLine)) continue;
      const raw = memberToRawSymbol(member);
      raw.enclosing = struct.name;
      return raw;
    }
    return structToRawSymbol(struct);
  }
  return null;
}

/**
 * 文本兜底：按名找符号（`--symbol` 路径）。
 *
 * 优先级与 AST 路径一致：**优先顶层 struct**，再按 `startLine` 升序取第一个。
 * 顶层 struct 先于它的成员，是因为「查询一个组件名」比「查组件里的方法」更常见，
 * 而 struct 与成员同名在 ArkTS 里不可达（成员名不能等于外层类型名而不产生歧义）。
 */
function findTextSymbolByName(scan: TextScan, name: string): ArktsRawSymbol | null {
  for (const struct of scan.structs) {
    if (struct.name === name) return structToRawSymbol(struct);
  }
  const found: ArktsRawSymbol[] = [];
  for (const struct of scan.structs) {
    for (const member of scan.members.get(struct.name) ?? []) {
      if (member.name !== name) continue;
      const raw = memberToRawSymbol(member);
      raw.enclosing = struct.name;
      found.push(raw);
    }
  }
  found.sort((a, b) => a.startLine - b.startLine);
  return found[0] ?? null;
}

// ---------------------------------------------------------------------------
// 对外导出：findArktsSymbolAt / findArktsSymbolByName
// ---------------------------------------------------------------------------

/**
 * 在 tree 上定位包含某行（1-based）的最内层具名符号，并产出 ArktsRawSymbol。
 *
 * 与 cpp.ts 的 findSymbolAt 语义对齐：多级嵌套取最内层。
 *
 * 定位方式与 cpp.ts 一致：取该行第一个非空白字符所在的最内层节点，向上找第一个
 * 可具名、且不是「对象字面量方法」的祖先。遇到 `export` / `declare` / `const`
 * 包裹层时向下取第一个可具名子节点（悬停在 `export` 关键字上也能落到真正的符号）。
 *
 * **`struct` 的兜底**：AST 里找不到符号时，才回退到文本层。顺序不能反——文本层
 * 只看得到 struct 与它的成员，AST 能覆盖普通 TS 文件里的全部符号；先文本后 AST
 * 会让一个恰好也叫 `struct X` 的普通代码片段遮蔽真正的 AST 结果。
 *
 * `root` 为 `null` 时仍返回文本层结果：`arkts.ts` 的调用方（CLI 的 `--symbol`）在
 * tree-sitter 不可用时也想要一个名字与行号，这正是降级链最后一档（04 §5.8 L4）的
 * 「结构」部分。**不要**把它实现成「没有 AST 就返回 null」。
 */
export function findArktsSymbolAt(
  root: Node | null,
  source: string,
  line: number,
): ArktsRawSymbol | null {
  if (!Number.isFinite(line)) return null;
  const row = Math.trunc(line) - 1;
  if (row < 0) return null;

  if (root !== null) {
    const fromAst = findSymbolAtOnTree(root, source, row);
    if (fromAst !== null) return fromAst;
  }

  const scan = scanTextLayer(source);
  return findTextSymbolAt(scan, Math.trunc(line));
}

/** AST 层的按行定位（对应 cpp.ts 的 `findSymbolAtTs`）。 */
function findSymbolAtOnTree(root: Node, source: string, row: number): ArktsRawSymbol | null {
  if (row > root.endPosition.row) return null;
  const column = firstNonBlankColumn(source, row);
  const start = root.descendantForPosition({ row, column });
  let cur: Node | null = start === null ? root : start;

  while (cur !== null) {
    if (isArktsSymbolNode(cur) && !isLocalDeclaration(cur)) {
      const raw = toArktsRawSymbol(cur, source);
      if (raw !== null) return raw;
    }
    // `export class X` / `declare function g` / `const a = 1` 这一行落在包裹层的
    // 头部（关键字 token），包裹层本身不可具名——向下取第一个可具名子节点。
    const inner = DECLARATION_WRAPPER_TYPES.has(cur.type) ? firstNameableChild(cur) : null;
    if (inner !== null && !isLocalDeclaration(inner)) {
      const raw = toArktsRawSymbol(inner, source);
      if (raw !== null) return raw;
    }
    // TS grammar 可将 ArkUI 装饰器作为声明的兄弟，或包在一个 ERROR 中。
    const detached = cur.type === 'decorator' && (cur.parent?.type === 'class_body' || cur.parent?.type === 'program');
    if (detached || (cur.type === 'ERROR' && decoratorTrivia(cur) !== null)) {
      const after = firstNameableAfter(cur);
      if (after !== null && !isLocalDeclaration(after)) {
        const raw = toArktsRawSymbol(after, source);
        if (raw !== null) return raw;
      }
    }
    cur = cur.parent;
  }
  return null;
}

/** 只跨过注释与其他装饰器，遇到代码、标点或无关的恢复节点就停止。 */
function firstNameableAfter(node: Node): Node | null {
  let sibling = node.nextSibling;
  while (sibling !== null && decoratorTrivia(sibling) !== null) sibling = sibling.nextSibling;
  if (sibling?.type === 'export_statement') return firstNameableChild(sibling);
  return sibling !== null && isArktsSymbolNode(sibling) ? sibling : null;
}

/**
 * 按名字在整棵树里找符号（`--symbol` 路径用）。
 *
 * 多个同名时：优先顶层、再按 startLine 升序取第一个（与 cpp.ts 的 findSymbolByName 同口径）。
 * 「顶层」指 `enclosing === null`（不在任何类 / 接口 / struct 里）。
 *
 * `root === null` 时只查文本层，理由同 `findArktsSymbolAt`。
 */
export function findArktsSymbolByName(
  root: Node | null,
  source: string,
  name: string,
): ArktsRawSymbol | null {
  if (name === '') return null;

  const found: ArktsRawSymbol[] = [];
  if (root !== null) {
    const visit = (node: Node): void => {
      if (isArktsSymbolNode(node) && !isLocalDeclaration(node)) {
        const raw = toArktsRawSymbol(node, source);
        if (raw !== null && raw.name === name) found.push(raw);
      }
      for (const child of node.namedChildren) {
        if (child !== null) visit(child);
      }
    };
    visit(root);
  }

  if (found.length > 0) {
    found.sort((a, b) => {
      const aTop = a.enclosing === null ? 0 : 1;
      const bTop = b.enclosing === null ? 0 : 1;
      if (aTop !== bTop) return aTop - bTop;
      return a.startLine - b.startLine;
    });
    return found[0] ?? null;
  }

  const scan = scanTextLayer(source);
  return findTextSymbolByName(scan, name);
}

// ---------------------------------------------------------------------------
// 对外导出：toArktsContextShape / arktsLangFromPath / extractArktsSymbol
// ---------------------------------------------------------------------------

/**
 * 把 ArktsRawSymbol 转成与 `SymbolContext` 前几个字段对齐的形状。
 *
 * **故意不返回完整 SymbolContext**：callers/callees/L3 在 ArkTS 下按 01 §6.5 必须置灰，
 * 由接线层决定如何填（本模块不越权）。
 *
 * 两处「有据可查的一次转换」：
 * - `kind`：`ArktsKindTag` → `SymbolKind`。02 §1.10 的取值域里**没有** `interface`、
 *   `struct` 也没有 `type-alias` 之外的独立标签，所以 `interface` → `'class'`
 *   （接口的方法语义与类最接近）、`type-alias` → `'typedef'`、`property` → `'field'`、
 *   `struct` → `'struct'`（这个有）、`const` → `'constant'`。转换一次写死在这里，
 *   不让上层二次判断。
 * - `degraded.callers`：**硬编码** `'disabled'`，不看任何输入。01 §6.5 的原文是
 *   「L3 直接置灰并提示当前语言暂不支持调用关系」——这是设计决定，不是「这一档
 *   恰好没查成」。所以即使将来 LS 档接上，也只可能改成 `'ok'` 之外的取值，
 *   绝不会是 `'failed'`。
 *
 * `degraded.index` 恒 `'ok'`：`index` 表示「索引命中」，本模块的符号就是从索引 /
 * AST 里取出来的，没有「查不到」这一情形（查不到时符号自身就是 `null`，走不到这里）。
 */
export function toArktsContextShape(
  raw: ArktsRawSymbol,
  relPath: string,
  /** 附加说明（`ArktsExtraction.degradations` 原样传入，保证 prompt 里的声明一致）。 */
  extraNotes: readonly string[] = [],
): {
  name: string;
  kind: string;
  qualName: string | null;
  signature: string | null;
  relPath: string;
  startLine: number;
  endLine: number;
  codeBody: string | null;
  languageId: 'arkts';
  degraded: { index: 'ok' | 'degraded'; callers: 'disabled'; notes: string[] };
} {
  const notes = [...extraNotes];
  // 摄取进来的 extraNotes 可能已含恒有的尽力而为标注；这里保证它**一定**存在，
  // 且不重复。
  if (!notes.includes(NOTE_BEST_EFFORT)) notes.unshift(NOTE_BEST_EFFORT);
  if (!notes.includes(NOTE_CALLERS_DISABLED)) notes.push(NOTE_CALLERS_DISABLED);

  return {
    name: raw.name,
    kind: mapKind(raw.kindTag),
    // qualName 与 02 §2.2 的 `qual_name` 同口径：**含自身**、用 `::` 拼接。
    qualName: raw.enclosing === null ? null : `${raw.enclosing}::${raw.name}`,
    signature: raw.signature.trim() === '' ? null : raw.signature,
    relPath,
    startLine: raw.startLine,
    endLine: raw.endLine,
    codeBody: raw.body,
    languageId: 'arkts',
    degraded: {
      // 降级链走到 tree-sitter 档，索引层面天然是「命中」：符号本身来自 AST。
      index: raw.nodeType.startsWith(TEXT_NODE_PREFIX) ? 'degraded' : 'ok',
      callers: 'disabled',
      notes,
    },
  };
}

/** `ArktsKindTag` → `SymbolKind`（02 §1.10 的 13 个标签）。 */
function mapKind(kind: ArktsKindTag): string {
  switch (kind) {
    case 'function':
      return 'function';
    case 'method':
      return 'method';
    case 'class':
    case 'interface':
      return 'class';
    case 'struct':
      return 'struct';
    case 'enum':
      return 'enum';
    case 'property':
      return 'field';
    case 'const':
      return 'constant';
    case 'type-alias':
      return 'typedef';
    default:
      return 'unknown';
  }
}

/**
 * 语言 ID 判定：`.ets` → 'arkts'，`.ts`/`.tsx` → 'typescript'，其他 → null。
 *
 * **`.tsx` 的风险**（实测）：本仓库的 `treesitter.ts` 只加载
 * `tree-sitter-typescript.wasm`（`WASM_BY_LANG` 里 `.tsx` 根本没有，`langFromPath`
 * 也只认 `.ts` / `.mts` / `.cts`），所以 `.tsx` 的 JSX 部分解析会失败
 * （`<div/>` 会退化成 `type_assertion`）。这里仍把 `.tsx` 判成 `'typescript'`，
 * 是因为**语言 ID 的用途是展示与 L3 置灰**，与「能不能解析」是两件事；真正
 * 需要拦住 `.tsx` 的地方是 `treesitter.parse()`（它自己返回 `null`）。
 */
export function arktsLangFromPath(relPath: string): 'arkts' | 'typescript' | null {
  const ext = extensionOf(relPath);
  if (ext === '.ets') return 'arkts';
  if (ext === '.ts' || ext === '.tsx') return 'typescript';
  return null;
}

/**
 * 一次完整提取：解析 → 定位 → 组装降级说明。
 *
 * 这是给接线层（`extract.ts`）用的便捷入口，`root` 可为 `null`（tree-sitter 不可用，
 * 即 04 §5.8 的最后一档）。
 *
 * 降级说明的生成规则（每条都有独立测试）：
 * 1. **恒有** `NOTE_BEST_EFFORT`：05 §M5 明写的「ArkTS 支持为尽力而为」。
 * 2. 符号来自 `text:` 前缀（`struct` 文本兜底）→ `NOTE_STRUCT_FALLBACK`。
 * 3. `hasTypeAnnotation === false` 且（签名缺失或短于阈值）→ `NOTE_SIGNATURE_UNCERTAIN`。
 * 4. `root === null` → `NOTE_NO_SYNTAX`。
 * 5. L3 置灰说明**不在这里**，在 `toArktsContextShape()`：那是 Context 形状的一部分，
 *    与「提取到了什么」无关。
 */
export function extractArktsSymbol(
  root: Node | null,
  source: string,
  line: number,
  opts: { name?: string | null } = {},
): ArktsExtraction {
  const degradations: string[] = [NOTE_BEST_EFFORT];
  if (root === null) degradations.push(NOTE_NO_SYNTAX);

  const symbol =
    opts.name === undefined || opts.name === null
      ? findArktsSymbolAt(root, source, line)
      : findArktsSymbolByName(root, source, opts.name);

  // `mode` 描述的是**这一档用什么解析器跑的**，不是「找到没找到」：
  // `root === null` 说明语法档本身不可用（04 §5.8 的最后一档），这时即使文本层
  // 还能给个名字，也只能记 `'none'`——否则上游会把 text 兜底的结构当成
  // tree-sitter 的解析结论缓存起来。
  const mode: ArktsMode = root === null ? 'none' : 'tree-sitter';
  if (symbol === null) return { mode, symbol: null, degradations };

  if (symbol.nodeType.startsWith(TEXT_NODE_PREFIX)) degradations.push(NOTE_STRUCT_FALLBACK);
  if (!symbol.hasTypeAnnotation && symbol.signature.length < MIN_RELIABLE_SIGNATURE_CHARS) {
    degradations.push(NOTE_SIGNATURE_UNCERTAIN);
  }

  return { mode, symbol, degradations };
}
