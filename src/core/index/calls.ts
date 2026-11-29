/**
 * 同文件调用关系（callers / callees）的 AST 抽取。
 *
 * 设计依据（唯一权威，本文不另立判据）：
 * - `docs/design/04-symbol-resolution.md` §2.5（callers 的过滤规则与已知漏报）、
 *   §2.6（callees 用 tree-sitter 就地解析当前文件、宏要排除、`CallEdge` 的字段口径）、
 *   §4.4 / §7.6.1（8 个上限与截断 note 的固定措辞）；
 * - `src/core/types.ts` 的 `CallEdge`（`name` / `relPath` / `line`）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么只做「同文件」，以及为什么这不是偷懒
 * ─────────────────────────────────────────────────────────────────────────
 * 04 §2.5 给 callers 的原始方案是 `grep -w` 扫 build scope。这条路在本仓库**不能照抄**：
 *
 * 1. **同名冲突**。本机实测 `graphic.tags` 里 `SystemTime` 有 **5 条**定义，4 条在各自
 *    文件的匿名 namespace 里（每个 TU 一份私有拷贝）；`Instance` 有 **67 条**、`Render`
 *    11 条。裸名 grep 会把互不相干的函数混成一张图，对每一个符号都是错的。
 * 2. **无法收敛**。04 §7.4 的 L1/L2/L3 三层范围是按「文件清单」升级的，不含任何作用域
 *    信息；设计里唯一的收敛手段（§2.5 规则 4「receiver 类型匹配」）自己标注为
 *    **未验证**。拿一个未验证的判据去产出「谁调用了它」，就是把猜测写成事实。
 * 3. **成本收益**。AST 扫描当前文件**不需要任何外部工具、不需要猜类型、不会跨 TU 混淆**：
 *    调用点就在语法树里，调用者是「覆盖该调用点的最内层具名函数」，这是 tree-sitter
 *    已经算好的事实，不是推断。
 *
 * 所以本模块只给**同文件**的边，并在 `notes` 里如实说明覆盖范围。跨文件的边只有在
 * 调用点写了限定名（`A::B::name`）且 tags 索引能**唯一**确定定义时才给——那一条的
 * 判据是「唯一命中」，不是「最像」（`resolveCallChain` 的说明里有细节）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 跨文件 callers：只留注入点，不在这里实现搜索
 * ─────────────────────────────────────────────────────────────────────────
 * 「谁调用了这个符号」的跨文件答案在修正裸名混桶之前不应该由本模块自己给。
 * 但宿主侧可能已经有更可靠的查法（限定名搜索、编辑器 API、带作用域的索引），
 * 所以本模块暴露一个窄接口 `CrossFileCallLookup`（`cross-file-lookup.ts`），
 * 由接线方注入，并用纯函数 `mergeCallers` 做合并。合并逻辑**不改** `extractSymbol`
 * 的同步签名（改成 async 会牵动全部调用方与缓存路径，收益不匹配风险）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * `null` 与 `[]` 的区别（`01` §2.6 纪律 2）
 * ─────────────────────────────────────────────────────────────────────────
 * - `callers` 返回**非空数组**：同文件里确实找到了调用点。**不是全集**（跨文件没查），
 *   所以 `degraded.callers` 记 `'ok'` 的同时必须配一条覆盖范围的 note。
 * - `callers` 返回 `null`：同文件里一个调用点都没找到。**不能返回 `[]`**——`[]` 的
 *   契约含义是「搜过、确实没有」，而本模块只搜了一个文件，说「确实没有」是假事实。
 * - `callees` 返回数组（可为空）：函数体内的调用点是**穷举**的（语法树上全部
 *   `call_expression`），但能确定定义位置的只有同文件与唯一限定的那部分，其余名字
 *   解析不到就**不输出**——只给名字不给定义位置的边等于没给（任务要求每条边带位置）。
 *
 * 本文件属于 `src/core/**`：**禁止** import `vscode`；`web-tree-sitter` 只 `import type`。
 */

import type { Node } from 'web-tree-sitter';

import type { RawSymbol } from '../parse/cpp.ts';
import type { CallEdge } from '../types.ts';
import type { CrossFileCallLookup } from './cross-file-lookup.ts';
import type { TagIndex } from './ctags.ts';

/** callers / callees 各最多给几条（04 §2.5 / §4.4 的 8 个上限）。 */
export const MAX_CALL_EDGES = 8;

/**
 * 截断 note 的**固定措辞**（04 §7.6.1 末行 + 01 §2.6，评估器按逐字比对）。
 * 被调用方一条文档没给措辞，按同一句式镜像，并在本文件里注明这是镜像而非原文。
 */
export const CALLERS_TRUNCATED_NOTE = '调用方仅列出前 8 个，可能存在更多';
export const CALLEES_TRUNCATED_NOTE = '被调用方仅列出前 8 个，可能存在更多';

/**
 * 覆盖范围 note：只要本次给出了任何一条边，就必须带上，否则模型会把「同文件」当成
 * 「全项目」。措辞里不写具体数字（边的条数已经在上限里变了），只写范围。
 */
export const SAME_FILE_SCOPE_NOTE = '调用关系仅来自当前文件的语法树扫描，跨文件调用方未查';

/**
 * 跨文件搜索**真的查成**（`CrossFileCallLookup` 返回了非 `null`）时的覆盖范围 note。
 *
 * 与 `SAME_FILE_SCOPE_NOTE` **互斥**：查成之后再说「跨文件调用方未查」就是假事实，
 * 接线方必须用本句替换掉那一句（`mergeCallers` 的返回值里只给本句，见其说明）。
 * 措辞不承诺搜索的收敛质量：同名混淆的风险由注入的实现自己负责，core 只报告范围。
 */
export const PROJECT_SCOPE_NOTE = '调用方来自全项目符号搜索';

/** 一条链式调用的定义位置（`relPath` 相对工作区根；未知为 `null`）。 */
export interface CallTargetLocation {
  relPath: string | null;
  line: number | null;
}

/**
 * 调用链 → 定义位置的解析器（跨文件部分）。
 *
 * 由 `createTagsResolver` 用 tags 索引实现；也可以由调用方注入别的实现（本模块不关心
 * 它怎么查，只要求「查不到或**不唯一**时必须返回 `null`」）。
 */
export interface CallGraphResolver {
  /** `chain` 是调用点原文（如 `RSMainThread::Instance()->RequestNextVSync`）。 */
  resolve(chain: string): CallTargetLocation | null;
}

/** `extractSymbol` 传给本模块的选项。`resolver` 缺失时只解析同文件定义。 */
export interface CallGraphOptions {
  resolver?: CallGraphResolver;
  /**
   * 跨文件调用方的查找器（`cross-file-lookup.ts`）。
   *
   * **`collectSameFileCalls` 不会调用它**：那是同步函数，await 一个 Promise 会把它连同
   * `extractSymbol` 与所有缓存路径一起改成异步，收益不匹配风险。它在这里只为让接线方
   * 通过同一个选项对象传递；真正的合并在调用方侧调用 `mergeCallers` 完成。
   */
  crossFile?: CrossFileCallLookup;
}

/** 一次扫描的结果。`callers` 的 `null` 语义见文件头。 */
export interface CollectedCalls {
  callers: CallEdge[] | null;
  callees: CallEdge[];
  /** 需要并入 `degraded.notes` 的句子（覆盖范围、截断）。没有就不加。 */
  notes: string[];
}

// ---------------------------------------------------------------------------
// 调用链文本的解析
// ---------------------------------------------------------------------------

/** 控制流关键字与编译器内建：它们不是「被调函数」（与 `extract.ts` 的清单同源）。 */
const NON_CALL_WORDS: ReadonlySet<string> = new Set([
  'if', 'for', 'while', 'switch', 'return', 'throw', 'sizeof', 'catch', 'do',
  'else', 'case', 'new', 'delete', 'alignof', 'decltype', 'static_assert',
  'defined', 'typeid', 'noexcept', 'template', 'operator', 'co_await', 'co_return',
  'co_yield', 'requires', 'and', 'or', 'not',
]);

/** 全大写标识符按宏处理（04 §2.6：`RS_LOGD` / `RS_OPTIONAL_TRACE_NAME` 不进名单）。 */
const MACRO_LIKE_RE = /^[A-Z][A-Z0-9_]*$/;

/** 合法的 C++ 标识符（调用链末段必须是它，否则是表达式/字面量，不参与解析）。 */
const IDENT_RE = /^[A-Za-z_]\w*$/;

/** 去掉模板实参：`ReinterpretCast<RSScreenRenderNode>` → `ReinterpretCast`。 */
function stripTemplateArgs(text: string): string {
  let out = text;
  for (let guard = 0; guard < 8; guard++) {
    const next = out.replace(/<[^<>]*>/g, '');
    if (next === out) return out;
    out = next;
  }
  return out;
}

/** 调用点原文规范化：折叠空白（跨行调用在源码里可能换行）。 */
function normalizeChain(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * 取调用链的**末段名字**：`RSMainThread::Instance()->RequestNextVSync` → `RequestNextVSync`。
 *
 * 为什么取末段而不是整条链：真正被调的是最后那个函数；前面的 `->` / `.` 是 receiver
 * 链，类型要类型推断才知道（04 §2.6 明确说「tree-sitter 不做」）。末段是唯一能直接
 * 用来查定义的键。
 */
export function baseNameOf(chain: string): string | null {
  const text = stripTemplateArgs(normalizeChain(chain));
  const parts = text.split(/->|\.|::/);
  const last = parts[parts.length - 1]?.trim() ?? '';
  return IDENT_RE.test(last) ? last : null;
}

/**
 * 取调用链的**限定前缀**：`A::B::name` → `A::B`。
 *
 * 含 `->` / `.` 时返回 `null`：`node->GetId` 的前缀是变量名不是类型名，拿它去和
 * ctags 的 `class:` 比只会得到错的匹配（04 §2.6「真正被调的那个类要类型推断」）。
 */
export function qualifierOf(chain: string): string | null {
  const text = stripTemplateArgs(normalizeChain(chain));
  if (text.includes('->') || text.includes('.')) return null;
  const cut = text.lastIndexOf('::');
  return cut < 0 ? null : text.slice(0, cut);
}

// ---------------------------------------------------------------------------
// 同文件符号表与调用点收集
// ---------------------------------------------------------------------------

/** 文件里的一个函数定义（供同文件解析用）。 */
interface FileFunction {
  name: string;
  scope: string | null;
  startLine: number;
  endLine: number;
  node: Node;
}

/** 一个调用点：链原文 + 所在行 + 所属函数（`null` 表示在函数外，如全局初始化器）。 */
interface CallSite {
  chain: string;
  line: number;
  owner: FileFunction | null;
}

/** 深度受限的节点遍历（与 `extract.ts` 的同类工具同口径：只进具名子节点）。 */
function walk(root: Node, visit: (node: Node) => void): void {
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) continue;
    visit(node);
    for (const child of node.namedChildren) {
      if (child !== null) stack.push(child);
    }
  }
}

/** 收集文件里全部 `function_definition`（名字取自带限定前缀的 declarator）。 */
function collectFunctions(root: Node, lineOf: (node: Node) => number): FileFunction[] {
  const out: FileFunction[] = [];
  walk(root, (node) => {
    if (node.type !== 'function_definition') return;
    const declarator = node.childForFieldName('declarator');
    const name = declaratorName(declarator);
    if (name === null) return;
    out.push({
      name: name.name,
      scope: name.scope,
      startLine: node.startPosition.row + 1,
      endLine: lineOf(node),
      node,
    });
  });
  return out;
}

/**
 * 从 declarator 链上取名字与限定前缀。
 *
 * 为什么不复用 `extract.ts` 的 `declaratorName`：它是模块私有函数，且只返回裸名；
 * 本模块还要 `A::B::f` 的前缀来区分同名方法（同文件重载/多类同名是实测存在的情况，
 * `rs_main_thread.h` 里 `AddToUnmappedCacheSet` 就有两份定义）。这里的遍历方式与
 * `cpp.ts` 的 `splitDeclarator` 同构：剥掉包装 declarator，再取
 * `qualified_identifier` / `identifier` / `field_identifier` 的 `name` 字段。
 */
function declaratorName(declarator: Node | null): { name: string; scope: string | null } | null {
  /** 只是包装，不是名字本身（与 `cpp.ts` 的 `DECLARATOR_WRAPPER_TYPES` 同集合）。 */
  const WRAPPER = new Set([
    'pointer_declarator', 'reference_declarator', 'array_declarator', 'init_declarator',
    'parenthesized_declarator', 'attributed_declarator', 'function_declarator',
    'abstract_function_declarator',
  ]);
  let cur: Node | null = declarator;
  for (let depth = 0; cur !== null && depth < 16; depth++) {
    if (cur.type === 'qualified_identifier') {
      const nameNode = cur.childForFieldName('name');
      const scopeNode = cur.childForFieldName('scope');
      if (nameNode === null) return null;
      const name = nameNode.text;
      if (!IDENT_RE.test(name)) return null;
      return { name, scope: scopeNode === null ? null : normalizeChain(scopeNode.text) };
    }
    if (cur.type === 'identifier' || cur.type === 'field_identifier') {
      return IDENT_RE.test(cur.text) ? { name: cur.text, scope: null } : null;
    }
    if (!WRAPPER.has(cur.type)) return null;
    const inner = declaratorChild(cur);
    if (inner === null) return null;
    cur = inner;
  }
  return null;
}

/** 取 declarator 的下一层：先看 `declarator` 字段，再看第一个像 declarator 的具名子节点。 */
function declaratorChild(node: Node): Node | null {
  const field = node.childForFieldName('declarator');
  if (field !== null) return field;
  for (const child of node.namedChildren) {
    if (child === null) continue;
    if (
      child.type === 'identifier' || child.type === 'field_identifier' ||
      child.type === 'qualified_identifier' || child.type === 'pointer_declarator' ||
      child.type === 'reference_declarator' || child.type === 'array_declarator' ||
      child.type === 'function_declarator' || child.type === 'parenthesized_declarator' ||
      child.type === 'attributed_declarator' || child.type === 'init_declarator'
    ) {
      return child;
    }
  }
  return null;
}

/** 收集文件里全部调用点（按出现顺序无关，调用方自己在用的时候排序）。 */
function collectCallSites(functions: readonly FileFunction[]): CallSite[] {
  const sites: CallSite[] = [];
  for (const fn of functions) {
    walk(fn.node, (node) => {
      if (node.type !== 'call_expression') return;
      const callee = node.childForFieldName('function');
      if (callee === null) return;
      const chain = normalizeChain(callee.text);
      if (chain === '') return;
      const line = node.startPosition.row + 1;
      // 定义行本身（函数签名里可能出现 `f(...)` 形式的声明器）不算调用：
      // 04 §2.5 规则 1「排除本符号的定义行」。
      if (line === fn.startLine) return;
      sites.push({ chain, line, owner: fn });
    });
  }
  return sites;
}

// ---------------------------------------------------------------------------
// 解析：同文件优先，其次「限定名唯一命中」
// ---------------------------------------------------------------------------

/**
 * 取带 `->` / `.` 的调用链里 receiver 的**静态类名**，拿不到返回 `null`。
 *
 * `RSMainThread::Instance()->RequestNextVSync` → `RSMainThread`（receiver 是
 * `RSMainThread::Instance`，它的限定前缀就是类）；`renderThreadParams_->SetX` → `null`
 * （receiver 是裸变量，类型要类型推断，04 §2.6 明确说 tree-sitter 不做）。
 *
 * 这个函数存在的唯一目的是**避免把 `a->f()` 认成同文件里另一个类的 `f`**：本机实测
 * `rs_main_thread.cpp` 的 `Render` 里 `renderThreadParams_->SetCurtainScreenUsingStatus(...)`
 * 会被裸名匹配到 `RSMainThread::SetCurtainScreenUsingStatus`，那是**错的边**。
 * 按 receiver 静态类过滤后这条自然消失，代价是纯变量 receiver 的合法边也一起丢——
 * 与「宁可漏，不可混」一致。
 */
export function receiverClassOf(chain: string): string | null {
  const text = stripTemplateArgs(normalizeChain(chain));
  const cut = text.search(/->|\./);
  if (cut < 0) return null;
  const receiver = text.slice(0, cut);
  const lastQualified = receiver.lastIndexOf('::');
  if (lastQualified < 0) return null;
  return receiver.slice(0, lastQualified);
}

/** 同文件同名函数的数量（用于判断裸名调用是否有歧义）。 */
function countByName(functions: readonly FileFunction[], name: string): number {
  let count = 0;
  for (const fn of functions) if (fn.name === name) count++;
  return count;
}

/** `scope` 是否就是 `qualifiedClass` 或以它为结尾（`OHOS::Rosen::RSMainThread` vs `RSMainThread`）。 */
function scopeMatches(scope: string | null, qualifiedClass: string): boolean {
  if (scope === null) return false;
  return scope === qualifiedClass || scope.endsWith(`::${qualifiedClass}`) ||
    qualifiedClass.endsWith(`::${scope}`);
}

/**
 * 判断一个调用点是否**可能**是 `self` 的调用方：只看调用链的写法，不看调用点上下文。
 *
 * `baseNameOf` 只取末段，所以「末段同名」远不足以证明是同一个函数。这里按调用链
 * 的三种形态分流，判据全部是源码里能直接看到的事实：
 *
 * 1. **含 `->` / `.`（receiver 链）一律不认**。前缀是**变量名**不是类型名
 *    （`qualifierOf` 对这类链返回 `null` 的原因），要判断 `p->f()` 里的 `f` 属于哪个类
 *    只能靠类型推断，tree-sitter 不做（04 §2.6）。实测反例：`RSMainThread::Init`
 *    在本文件唯一，旧实现把 `RSUniHwcEventManager::GetInstance().Init()`、
 *    `receiver_->Init()`、`processor->Init()` 等 9 处全写成了它的调用方——这是往
 *    prompt 里写假事实，比漏报严重。宁可漏，不可混。
 * 2. **写清 `A::name` 的限定调用**：限定前缀必须与 `self.scope` 相容（`selfScope`
 *    可能就是 `A`，也可能是以 `A` 结尾的更长命名空间路径）。`self.scope === null`
 *    （无外层作用域的裸函数）时带 `::` 的调用一定属于某个作用域，不可能是它。
 * 3. **真正裸的 `name(...)`**：
 *    - 本文件同名唯一（`ambiguous === false`）→ 认。这是 C++ 里同名解析到当前
 *      作用域的常规形态，不能误伤。
 *    - 本文件有多份同名定义 → 不认。裸名到底解析到哪一份没有答案，旧实现的
 *      `ambiguous` 分支本来就要求写清限定名，这里保持原判据不放松。
 *
 * 抽成函数而不是在两个分支里各写一遍：receiver 链的排除必须两条路径**同时**生效，
 * 分开写迟早漂移（旧缺陷正是只在 `ambiguous` 分支里有检查、另一条路完全没有）。
 */
function mayCallSelf(chain: string, selfScope: string | null, ambiguous: boolean): boolean {
  const text = stripTemplateArgs(normalizeChain(chain));
  // 1. receiver 链：类型未知，不认（理由见上）。
  if (text.includes('->') || text.includes('.')) return false;
  const qualifier = qualifierOf(text);
  if (qualifier === null) return !ambiguous;
  // 2. 限定调用：要有可比的 self 作用域，且两者相容。
  if (selfScope === null) return false;
  return selfScope === qualifier || selfScope.endsWith(`::${qualifier}`) ||
    qualifier.endsWith(`::${selfScope}`);
}

/**
 * 把一条调用链解析到一个**确定**的定义位置。
 *
 * 判据按顺序（全部靠已算好的事实，不做类型推断）：
 * 1. **receiver 有静态类名**（`A::B::f()->g` 里的 `A::B`）时，只认 scope 等于该类的
 *    同文件定义；对不上就放弃——`a->f()` 里的 `f` 属于 `a` 的类，不是本文件里
 *    任意一个 `f`（见 `receiverClassOf` 的实测反例）。纯变量 receiver（`p->f`）没有
 *    类型信息，同样只接受 scope 为空的同文件自由函数，否则放弃；
 * 2. **同文件同名唯一** → 直接命中（`relPath` = 当前文件）；
 * 3. **同文件同名多份**（重载 / 多类同名）→ 调用点写了限定名且与某份的 `scope`
 *    相等时才命中，否则放弃（宁可漏，不可混）；
 * 4. **调用点写了限定名且注入的 resolver 唯一命中** → 用 resolver 给的位置；
 * 5. 其余（裸名不在本文件）→ 放弃。
 */
function resolveCall(
  chain: string,
  functions: readonly FileFunction[],
  relPath: string,
  resolver: CallGraphResolver | undefined,
): { fn: FileFunction | null; location: CallTargetLocation } | null {
  const base = baseNameOf(chain);
  if (base === null || NON_CALL_WORDS.has(base) || MACRO_LIKE_RE.test(base)) return null;

  const sameName = functions.filter((fn) => fn.name === base);

  // ── 第 1 条：receiver 有静态类名 / 有 `->` 但无类名 ──
  const hasReceiver = /->|\./.test(stripTemplateArgs(normalizeChain(chain)));
  if (hasReceiver) {
    const receiverClass = receiverClassOf(chain);
    const matched = sameName.filter((fn) =>
      receiverClass === null ? fn.scope === null : scopeMatches(fn.scope, receiverClass),
    );
    const only = matched.length === 1 ? matched[0] : undefined;
    return only === undefined ? null : { fn: only, location: { relPath, line: only.startLine } };
  }

  if (sameName.length === 1) {
    const only = sameName[0];
    if (only !== undefined) {
      return { fn: only, location: { relPath, line: only.startLine } };
    }
  }
  if (sameName.length > 1) {
    const qualifier = qualifierOf(chain);
    if (qualifier !== null) {
      const matched = sameName.filter((fn) => scopeMatches(fn.scope, qualifier));
      const only = matched.length === 1 ? matched[0] : undefined;
      if (only !== undefined) return { fn: only, location: { relPath, line: only.startLine } };
    }
    return null;
  }

  if (resolver !== undefined && qualifierOf(chain) !== null) {
    const location = resolver.resolve(chain);
    if (location !== null) return { fn: null, location };
  }
  return null;
}

// ---------------------------------------------------------------------------
// 对外入口
// ---------------------------------------------------------------------------

/**
 * 扫描当前文件，给出 `self` 这个符号的 `callers` / `callees`。
 *
 * `self` 的 `name` 必须是**裸名**（`RawSymbol.name` 就是裸名，见 `cpp.ts` 的字段说明）。
 * `relPath` 是当前文件相对工作区根的路径（`02` §2.1），用来填 `CallEdge.relPath`。
 *
 * 复杂度：每个 `function_definition` 各走一遍子树，总体是 O(文件节点数)；实测
 * `rs_main_thread.cpp`（5,296 行）一次完整扫描远低于 04 §2.6 的 30 ms 预算。
 */
export function collectSameFileCalls(
  root: Node,
  self: RawSymbol,
  relPath: string,
  opts: CallGraphOptions = {},
): CollectedCalls {
  /** `function_definition` 的结束行：用节点自己的 `endPosition`（含结尾 `}`）。 */
  const lineOf = (node: Node): number => node.endPosition.row + 1;
  const functions = collectFunctions(root, lineOf);
  const sites = collectCallSites(functions);

  // ── callees：函数体内的调用点，保持源码顺序（= 执行顺序，也就是「流程骨架」）──
  const calleeEdges: CallEdge[] = [];
  const calleeSeen = new Set<string>();
  let calleesTruncated = false;
  for (const site of sites) {
    if (site.owner === null) continue;
    if (site.owner.name !== self.name || site.owner.startLine !== self.startLine) continue;
    const hit = resolveCall(site.chain, functions, relPath, opts.resolver);
    if (hit === null) continue;
    // 自递归（`f` 里调 `f`）不是「被调用方」，会白占一条名额。
    if (hit.fn !== null && hit.fn.startLine === self.startLine) continue;
    const key = `${hit.location.relPath ?? ''}:${hit.location.line ?? 0}:${site.chain}`;
    if (calleeSeen.has(key)) continue;
    if (calleeEdges.length >= MAX_CALL_EDGES) {
      calleesTruncated = true;
      break;
    }
    calleeSeen.add(key);
    calleeEdges.push({ name: site.chain, relPath: hit.location.relPath, line: hit.location.line });
  }

  // ── callers：调用链末段等于 self 的裸名，且解析到 self 本体的调用点 ──
  const bare = self.name;
  const selfScope = self.scope;
  const callerEdges: CallEdge[] = [];
  const callerSeen = new Set<string>();
  let callersTruncated = false;
  if (countByName(functions, bare) >= 1) {
    const ambiguous = countByName(functions, bare) > 1;
    for (const site of sites) {
      if (site.owner === null) continue;
      // 自己调自己：不当作「调用方」，这是递归，不是上游。
      if (site.owner.startLine === self.startLine) continue;
      const base = baseNameOf(site.chain);
      if (base !== bare) continue;
      // 末段同名只是必要条件：receiver 链、别的类的限定调用都会得出同一个裸名。
      // 两条路径（同名唯一 / 同名多份）用同一个判定，见 `mayCallSelf`。
      if (!mayCallSelf(site.chain, selfScope, ambiguous)) continue;
      const ownerName = site.owner.scope === null ? site.owner.name : `${site.owner.scope}::${site.owner.name}`;
      if (callerSeen.has(ownerName)) continue;
      if (callerEdges.length >= MAX_CALL_EDGES) {
        callersTruncated = true;
        break;
      }
      callerSeen.add(ownerName);
      // `line` 记调用方的**定义行**（任务要求每条边带可导航的位置；调用点行号在
      // 同文件里可由调用方自己再算，定义行才是「跳到谁」需要的那一个）。
      callerEdges.push({ name: ownerName, relPath, line: site.owner.startLine });
    }
  }

  // ── notes：只写真实发生的范围/截断事实 ──
  const notes: string[] = [];
  const hasAnyEdge = callerEdges.length > 0 || calleeEdges.length > 0;
  if (hasAnyEdge) notes.push(SAME_FILE_SCOPE_NOTE);
  if (callersTruncated) notes.push(CALLERS_TRUNCATED_NOTE);
  if (calleesTruncated) notes.push(CALLEES_TRUNCATED_NOTE);

  return {
    // 一个调用点都没有 → `null`（「没查全」），不是 `[]`（「确实没有」）。理由见文件头。
    callers: callerEdges.length === 0 ? null : callerEdges,
    callees: calleeEdges,
    notes,
  };
}

// ---------------------------------------------------------------------------
// 跨文件 callers 的合并（纯函数，由接线方调用）
// ---------------------------------------------------------------------------

/** `mergeCallers` 的结果。`edges` 的 `null` / `[]` 语义见 `mergeCallers` 的说明。 */
export interface MergedCallers {
  /**
   * 合并后的调用方。
   * - `null`：跨文件**没查成**，这里只是同文件结果（或同文件也没有）。**不是全集**。
   * - 数组（可为空）：跨文件查过；空数组就是「整条链确实没有调用方」这个事实。
   */
  edges: CallEdge[] | null;
  /** 跨文件搜索是否真的查成（`findCallers` 返回了非 `null`）。`degraded.callers` 由它决定。 */
  queried: boolean;
  /**
   * 需要并入 `degraded.notes` 的句子（覆盖范围 + 截断）。
   *
   * 与 `collectSameFileCalls` 的 `notes` 拼接时按**字符串去重**即可：本函数复用的
   * 就是同一批常量，重复项逐字相同（`SAME_FILE_SCOPE_NOTE` / `CALLERS_TRUNCATED_NOTE`
   * 可能同时出现，但内容一样）。查成时本函数只给 `PROJECT_SCOPE_NOTE`，调用方必须
   * **去掉** `SAME_FILE_SCOPE_NOTE`——查过之后再说「跨文件调用方未查」是假事实。
   */
  notes: string[];
}

/** 去重键：`relPath + line + name`（三者一起才能定位到「同一个位置上的同一条边」）。 */
function callerKeyOf(edge: CallEdge): string {
  return `${edge.relPath ?? ''}:${edge.line ?? 0}:${edge.name}`;
}

/**
 * 把同文件 callers 与跨文件查找结果合并成一个可渲染的列表。
 *
 * ── 为什么不放进 `collectSameFileCalls` ──
 * 那个函数被 `extractSymbol`（同步）调用，await 一个 Promise 会把它、`extractSymbol`
 * 以及所有缓存/预热路径一起改成异步。跨文件搜索本身也是「可失败、可取消、可超预算」
 * 的一个外部动作，把它塞进同步的 AST 扫描既改坏签名，也把两种性质不同的证据混在
 * 一次调用里。所以合并做成**独立纯函数**，由将来接线的一方（已经处在 async 上下文
 * 的那一层）调用。
 *
 * ── 语义 ──
 * - `crossFile === undefined | null`（未注入 / 没查成）：返回的 `edges` 与 `sameFile`
 *   逐字段等价、`queried = false`。**这是缺省行为不漂移的硬约束**：`degraded.callers`
 *   仍是 `'deferred'`，覆盖范围仍只是同文件。
 * - `crossFile` 是数组：视为查过。两边都空时返回 `[]`（「查过、确实没有」），
 *   不是 `null`。
 * - 去重按 `relPath + line + name`；同一条边出现在两边只保留一份。
 * - 截断到 `MAX_CALL_EDGES`，截断时带 `CALLERS_TRUNCATED_NOTE`。
 *
 * ── 截断时谁优先：**同文件优先，按输入顺序，不重新排序** ──
 * 同文件的边是语法树里直接读出的事实（调用点必在、导航位置确定）；跨文件的边来自
 * 一个收敛质量由注入方负责的搜索，本机实测里裸名混桶风险是真实的。超额时丢掉
 * 可信度较低的证据，比按时序混排更符合「宁可漏，不可混」。也**不按路径排序**：
 * 排序只会让「哪一条被截掉」依赖文件名而不是证据质量，且会把同文件结果原有的
 * 源码顺序（= 阅读顺序）打乱。
 */
export function mergeCallers(
  sameFile: CallEdge[] | null,
  crossFile: CallEdge[] | null | undefined,
): MergedCallers {
  // ── 没查成：与 `collectSameFileCalls` 的缺省语义逐字段一致 ──
  // 这里**不截断**：`sameFile` 来自 `collectSameFileCalls`，已经按 `MAX_CALL_EDGES`
  // 截断并在它自己的 `notes` 里写了 `CALLERS_TRUNCATED_NOTE`；在这里再截一次只会让
  // 「不传 crossFile 时与现状逐字段相同」这条硬约束失效（也会重复一条 note）。
  if (crossFile === undefined || crossFile === null) {
    const edges = sameFile === null ? null : [...sameFile];
    const notes = edges !== null && edges.length > 0 ? [SAME_FILE_SCOPE_NOTE] : [];
    return { edges, queried: false, notes };
  }

  // ── 查成了：同文件在前、跨文件在后（截断优先级见函数说明）──
  const seen = new Set<string>();
  const edges: CallEdge[] = [];
  let truncated = false;
  for (const edge of [...(sameFile ?? []), ...crossFile]) {
    const key = callerKeyOf(edge);
    if (seen.has(key)) continue;
    seen.add(key);
    if (edges.length >= MAX_CALL_EDGES) {
      // 满了之后只标截断，不 break：后面的重复项没有丢信息，不该影响 note。
      truncated = true;
      continue;
    }
    edges.push({ ...edge });
  }

  const notes = [PROJECT_SCOPE_NOTE];
  if (truncated) notes.push(CALLERS_TRUNCATED_NOTE);
  // 查过之后 `[]` 是事实（两边都没有调用方），不是「没查全」。
  return { edges, queried: true, notes };
}

/**
 * `mergeCallers` 结果 → `degraded.callers` 的取值。
 *
 * 只有跨文件搜索**真的查成**才允许 `'ok'`：`'ok'` 在契约里声称整条调用链正常，
 * 而同文件扫描再准也只是覆盖面的一部分。没查成时保持 `'deferred'`——与
 * `extractSymbol` 现状一致，且不会把「同文件结果」说成全集。
 */
export function callersStatusOf(merged: MergedCallers): 'ok' | 'deferred' {
  return merged.queried ? 'ok' : 'deferred';
}

/**
 * 用 tags 索引做一个「唯一命中才给位置」的解析器。
 *
 * 收敛判据（对应 `docs/design/04-symbol-resolution.md` §2.6 的 `file` 字段说明，以及
 * 04 §3「调用方不需要索引」的反面：定义位置需要索引）：
 * 1. 先按**整条链**精确查（tags 同时收录限定名，如
 *    `OHOS::Rosen::RSMainThread::CheckFastCompose`），唯一命中就用；
 * 2. 否则按**末段裸名**查，用链上的限定前缀与 tag 的 `class:` / `namespace:` 字段
 *    （ctags 已经算好，不自己从文本猜）做双向后缀匹配；
 * 3. 匿名 namespace 的 tag **一律排除**——那是每个 TU 私有的拷贝，跨文件引用它必然错；
 * 4. 过滤后**必须恰好 1 条**才返回，0 条或多条都返回 `null`。
 *
 * 第 4 条是这个解析器唯一的价值所在：`Instance` 在 `graphic.tags` 里有 67 条定义，
 * 唯一命中几乎不会发生，于是它**返回 `null`**——这正是我们要的（宁可没有链接，
 * 不要错链接）。
 */
export function createTagsResolver(index: TagIndex): CallGraphResolver {
  /** 匿名 namespace / 匿名结构体里的符号是 TU 私有的，不能跨文件认（见函数说明第 3 条）。 */
  const isAnonymous = (scope: string | null): boolean =>
    scope !== null && (scope.includes('__anon') || scope.includes('anonymous'));

  return {
    resolve(chain: string): CallTargetLocation | null {
      const normalized = normalizeChain(chain);
      if (normalized === '') return null;

      const exact = index.findDefinitions(stripTemplateArgs(normalized));
      const exactUsable = exact.filter((entry) => !isAnonymous(entry.scope));
      if (exactUsable.length === 1) {
        const only = exactUsable[0];
        if (only !== undefined) {
          return { relPath: index.relativePath(only.file), line: only.line > 0 ? only.line : null };
        }
      }

      const base = baseNameOf(normalized);
      const qualifier = qualifierOf(normalized);
      if (base === null || qualifier === null) return null;

      const matched = index.findDefinitions(base).filter((entry) => {
        if (isAnonymous(entry.scope) || entry.scope === null) return false;
        return entry.scope === qualifier || entry.scope.endsWith(`::${qualifier}`) ||
          qualifier.endsWith(`::${entry.scope}`);
      });
      if (matched.length !== 1) return null;
      const only = matched[0];
      if (only === undefined) return null;
      return { relPath: index.relativePath(only.file), line: only.line > 0 ? only.line : null };
    },
  };
}
