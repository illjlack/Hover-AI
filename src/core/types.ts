/**
 * 跨模块共享类型集中定义。
 *
 * 本文件是 M1 阶段各模块之间**唯一**的类型来源：其他模块一律从这里 import，
 * **禁止**在别处重复定义同名类型（见 `docs/notes/m1-contracts.md` §1）。
 *
 * 约束（`docs/notes/m1-contracts.md` §0）：
 * - 只用 `type` / `interface` / 字面量联合，不得用 `enum` / `namespace` /
 *   构造函数参数属性（`erasableSyntaxOnly`）；
 * - 不得出现 `any`（`strict: true`）；
 * - 本文件只有类型，天然满足"类型擦除友好"；
 * - 不得 `import ... from 'vscode'`。
 *
 * 编辑器可附带文档身份和快照指纹，独立的命令行入口也能构造引用。
 */

/**
 * 符号引用。悬停/命令等入口把编辑器位置转成纯数据后传入 core 层，
 * 不含任何 vscode 类型，从根源上保证 core 可测试。
 *
 * 出处：`docs/design/04-symbol-resolution.md` §8.1。
 */
export interface SymbolRef {
  /** 相对工作区根的路径（POSIX 风格），口径见 `02` §2.1。 */
  relPath: string;
  /** 编辑器中的完整 URI，包含工作区路径及远程主机。 */
  documentUri?: string;
  /** 编辑器源码快照指纹，跨关闭/重新打开仍可区分内容。 */
  documentRevision?: string;
  /** 本次解释的项目配置和模型设置，非凭据。 */
  cacheScope?: string;
  /**
   * VS Code 的 `document.languageId`（如 `'cpp'` / `'c'` / `'arkts'` / `'typescript'`）。
   * 仅用于 provider 选择器与语言注册，**不进任何缓存 key、不参与 `lang` 判定**
   * （见 `04` §2.2 的 W32 说明）。
   */
  languageId: string;
  /** 行号，1-based。 */
  line: number;        // 1-based
  /** 列号（字符偏移），0-based。 */
  character: number;   // 0-based
  /** 光标处的单词，可能为 `null`（空白/注释/字符串内取不到时）。 */
  word: string | null;
  /** 文档版本号。未打开文档或命令行可用 -1。 */
  documentVersion: number;
}

/**
 * 04 的 13 个字符串标签（`04` §8.2 第 2 行）。
 *
 * 落库时映射成 `02` §1.10 的整数 0–10；`'unknown'` 表示无法判定。
 */
export type SymbolKind =
  | 'function' | 'method' | 'class' | 'struct' | 'union' | 'enum'
  | 'enumerator' | 'macro' | 'constant' | 'typedef' | 'field'
  | 'namespace' | 'unknown';

/**
 * 截断数据：一份数据、两种渲染（`04` §4.3.1）。
 *
 * A 族把 `(omitted, total, returns)` 渲染成 `code_body` 里的截断标记行；
 * B 族把 `(omitted, total)` 渲染成 `degraded.notes[]` 里的句子。
 * 两族的 `omitted`(N) 与 `total`(M) 必须逐字相同——不一致即实现 bug。
 *
 * 出处：`docs/design/04-symbol-resolution.md` §4.3.1。
 */
export interface Truncation {
  /** N：实际省略的行数（回退后的真实值，不是名义值）。 */
  omitted: number;   // N
  /** M：函数体总行数，口径为「`{` 所在行到 `}` 所在行」，签名行不计入。 */
  total: number;     // M
  /** K：省略区间内 `return` / `throw` 语句的处数（为 0 时也照写）。 */
  returns: number;   // K
}

/**
 * 一条调用边（调用方或被调用方）。
 *
 * 出处：`docs/design/04-symbol-resolution.md` §8.1。
 */
export interface CallEdge {
  /** 完整 receiver 链，如 `RSMainThread::Instance()->CheckFastCompose`（`04` §2.6）。 */
  name: string;
  /** 能唯一确定时给出相对路径，否则 `null`（口径见 `02` §2.1）。 */
  relPath: string | null;
  /** 调用点行号；`callees` 来自当前文件时必有。 */
  line: number | null;
}

/**
 * 相关常量引用。
 *
 * 出处：`docs/design/04-symbol-resolution.md` §8.2 第 8 行。
 */
export interface ConstantRef {
  /** 常量名。 */
  name: string;
  /** 常量值（源码字面文本）。 */
  value: string;
  /** 定义所在行号。 */
  defLine: number;
}

/**
 * 被引用的类型说明。
 *
 * 出处：`docs/design/04-symbol-resolution.md` §8.2 第 13 行。
 */
export interface TypeRef {
  /** 类型名。 */
  name: string;
  /** 能唯一定位时给出相对路径，否则 `null`。 */
  relPath: string | null;
  /** 一句话说明（来自注解或推断）。 */
  note: string;
}

/**
 * 条件编译下的其余备选定义（当前展示的那份之外）。
 *
 * 出处：`docs/design/04-symbol-resolution.md` §8.2 第 15 行。
 */
export interface Alternative {
  /** 备选定义起始行号，1-based。 */
  startLine: number;
  /** 备选定义的签名；取不到为 `null`。 */
  signature: string | null;
  /** 说明文字（如条件编译宏等）。 */
  note: string;
}

/**
 * 降级状态，对应 `04` §7.6.1 的六个置位判据。只用到的字段，不多造。
 *
 * 语义：`degraded = null` 表示全链路正常；非 `null` 时 `notes` 至少 1 条
 * （`index` 为必填四值联合，`clangd` / `callers` 为可选，`notes` 为必填字符串数组）。
 */
export interface Degraded {
  /**
   * 索引状态（必填四值联合）：
   * `'ok'` 索引命中；`'missing'` 索引查不到；`'stale-fixed'` 行号已纠偏；
   * `'stale-unfixable'` 纠偏失败（±200 内对不上）。
   */
  index: 'ok' | 'missing' | 'stale-fixed' | 'stale-unfixable';
  /** clangd 环节状态（可选）：正常 / 超时 / 不可用。 */
  clangd?: ClangdState;
  /** 调用关系环节状态（可选）：正常 / 失败 / 退到 L1 / 已推迟（deferCallers）。 */
  callers?: 'ok' | 'failed' | 'l1' | 'deferred';
  /** 给人读、给模型转述的降级说明句子（固定措辞，便于评估器比对）。 */
  notes: string[];
}

/**
 * clangd 环节的宿主事实（`Degraded.clangd` 的唯一来源）。
 *
 * - `'ok'`：一次定义查询返回了**校验通过**的定义（scheme 是 `file`、落在当前工作区、
 *   目标行确实含这个符号名）。它直接说明「这次语言服务给出了可用的位置」。
 * - `'timeout'`：clangd 在、工作区也有编译数据库，但本次 150ms 内没有拿到可用定义
 *   （索引还没就绪、或工程太大、或这个符号就是解析不出来）。只影响「定义位置」这一行。
 * - `'unavailable'`：没有 clangd 扩展，或工作区没有编译数据库，或文件不在任何工作区
 *   文件夹里。此时**不声称**任何依赖语言服务的能力。
 *
 * 之所以在 core 里定义成具名类型：`Degraded.clangd` 的取值被 prompt 的
 * 数据完整性段与诊断措辞共用，散落的字面量迟早会有一处写错而没人发现。
 */
export type ClangdState = 'ok' | 'timeout' | 'unavailable';

/**
 * 已校验过的「定义在哪」。
 *
 * 由宿主的定义查询产出、经 `ExplainDeps.definitionProbe` 交给 prompt 组装层；core
 * 只认识这个纯数据形状，不知道 vscode 的存在。三项都由宿主侧校验过（scheme、工作区、
 * 目标行含符号名），拿不到时整条为 `null`，**不存在「一半可信」的中间态**。
 */
export interface DefinitionLocation {
  /** 相对工作区根的 POSIX 路径。 */
  path: string;
  /** 1-based 行号。 */
  line: number;
  /** 目标行原文（已 trim、已截断）。 */
  snippet: string;
}

/**
 * 一次「定义位置」探测的完整结论：位置 + clangd 环节状态。
 *
 * 为什么把两者放在一起而不是让 core 分别接收：它们是**同一次查询**的两个面——
 * 查到了就是 `'ok'`，查了但没拿到有效结果就是 `'timeout'`，根本没查（没装扩展 /
 * 没有编译数据库）就是 `'unavailable'`。分开传会出现「有位置却是 unavailable」
 * 这种自相矛盾的组合。
 *
 * 这个类型只由宿主（`src/vscode/definition.ts` 的调用方）构造，core 只读。
 */
export interface DefinitionProbe {
  /** 已校验的定义位置；没有就是 `null`。 */
  definition: DefinitionLocation | null;
  /** 本次探测对应的 clangd 环节状态。 */
  clangd: ClangdState;
  /**
   * 宿主侧拼好的 `file:` URI（不含 `#L` 后缀）。
   *
   * core 不产生、不校验它，只透传给悬停卡片拼「定义」链接（渲染层自己接 `#L<line>`）。
   * 与 `definition` 同生共死：没查到定义时不带这个键，而不是写 `undefined`——
   * 「没有定义」只有一种形状，下游不必再区分「缺键」与「键在但为空」。
   */
  uri?: string;
}

/**
 * 符号上下文，对应 `04` §8.2 的 19 个字段。
 *
 * 第 17/18 个字段（`bodyHash` / `symbolKey`）不在此接口里，由缓存层按
 * `02` §2.4 / §2.2 从原料算出，见 `src/core/cache/key.ts`。
 *
 * 出处：`docs/design/04-symbol-resolution.md` §8.2。
 */
export interface SymbolContext {
  /** 字段 1：符号名，必须存在（取不到则 resolveSymbol 返回 null）。对应 `{{symbol_name}}`。 */
  name: string;
  /** 字段 2：符号种类，13 个标签之一，缺失时为 `'unknown'`。对应 `{{symbol_kind}}`。 */
  kind: SymbolKind;
  /** 字段 3：签名（已剥块注释，与 body_hash 用同一段文本），缺失为 `null`。对应 `{{signature}}`。 */
  signature: string | null;
  /** 字段 4：相对工作区根路径，必须存在。对应 `{{file_path}}`。 */
  relPath: string;
  /** 字段 5：模块角色，缺失为 `null`（M1 不做模块映射表）。对应 `{{module_role}}`。 */
  moduleRole: string | null;
  /** 字段 6：外层上下文（qual_name 去掉自身名字），缺失填 `'全局'`。对应 `{{enclosing_context}}`。 */
  enclosingContext: string;      // 缺失填 '全局'
  /** 字段 7：按 detail 档截断后的函数体，只有取不到函数体才为 `null`。对应 `{{code_body}}`。 */
  codeBody: string | null;
  /** 字段 8：相关常量，查过没有为 `[]`。对应 `{{related_constants}}`。 */
  relatedConstants: ConstantRef[];
  /** 字段 9：调用方；`[]` = 真没有，`null` = 没查成。对应 `{{callers}}`。 */
  callers: CallEdge[] | null;
  /** 字段 10：被调用方；`[]` = 真没有，`null` = 没查成。对应 `{{callees}}`。 */
  callees: CallEdge[] | null;
  /** 字段 11：同文件前后各 3 个符号名，缺失为 `[]`。对应 `{{sibling_symbols}}`。 */
  siblingSymbols: string[];
  /** 字段 12：文件头注释（前 15 行），缺失为 `null`。对应 `{{file_header_comment}}`。 */
  fileHeaderComment: string | null;
  /** 字段 13：被引用的类型说明，查不到为 `null`。 */
  referencedTypes: TypeRef[] | null;
  /** 字段 14：声明所在头文件的 rel_path，绝不猜，缺失为 `null`。 */
  declFile: string | null;
  /** 字段 15：条件编译的其余定义，缺失为 `[]`。 */
  alternatives: Alternative[];
  /** 字段 16：置信度，ERROR 子树内的定义记 `'low'`，默认 `'high'`。 */
  confidence: 'high' | 'low';
  /** 字段 19：降级状态，`null` 表示全链路正常。 */
  degraded: Degraded | null;
}

/**
 * 解析选项。
 *
 * 出处：`docs/design/04-symbol-resolution.md` §8.1 的 `ResolveOpts`；
 * M1 只实现 `detail` / `signal`，`deferCallers` 恒 `false`。
 */
export interface ResolveOpts {
  /**
   * 截断档位，默认 `'full'`。
   * `'full'` 完整执行四档截断；`'brief'` 只给函数体前 10 行 + 有省略时加标记
   * （两档语义的唯一权威见 `04` §8.1）。
   */
  detail?: 'brief' | 'full';
  /**
   * 是否推迟调用关系查询，默认 `false`。
   * 为 `true` 时 `callers` / `callees` 一起置 `null`、`degraded.callers = 'deferred'`，
   * 由调用方随后另调 `collectCallers(ctx)` 回填（`04` §2.9）。
   */
  deferCallers?: boolean;
  /** 取消信号，悬停离开时触发（`04` §2.10.3）。 */
  signal?: AbortSignal;
}
