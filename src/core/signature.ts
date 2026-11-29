/**
 * 从函数签名里**保守地**抽出「参数名」与「返回类型」。
 *
 * 为什么单独一个纯函数文件：面板预置问题（`core/prompt/presets.ts`）的六条规则里，
 * 「返回值是错误码 / bool」和「它和 XX 的锁是什么关系」分别需要 `returnType` 与
 * `paramNames`，而这两样只能从 `SymbolContext.signature` 解析（见
 * `docs/notes/commander-open-issues.md` §67）。解析本身不碰任何运行时状态，也不
 * import vscode（`src/core/**` 的统一约束），所以在纯 Node 下单测最合适。
 *
 * ## 保守原则：能确定才给值，不确定给 `null` / `[]`
 *
 * 这个模块的产物会直接变成用户看到的问题（「它和 undefined 的锁是什么关系？」这类
 * 事故就是这么来的），所以宁可少给：解析不了就让规则自己兜底，**绝不猜**。具体地：
 *
 * | 形态 | 结果 |
 * |---|---|
 * | `void Foo(int a, const std::string& b)` | params `['a','b']`，return `'void'` |
 * | `Result<T> Bar()` | params `[]`，return `'Result<T>'` |
 * | `void SetCallback(void (*cb)(int))` | params `['cb']`（函数指针参数不被逗号切错） |
 * | `int Add(int, int)`（参数无名） | params `[]`（无名参数不编造名字） |
 * | `void (*getHandler())(int)`（两个顶层括号组） | 两者都 `undefined` |
 * | `void Foo(int a, const char* p`（截断） | 括号不平衡 → 两者都 `undefined` |
 *
 * 已知解析不了的形态（一律回退，不猜）：
 * - 转换运算符 / 重载运算符 / 构造函数 / 析构函数：返回类型由语言规则隐含或不存在
 *   （参数仍然解析，只有返回类型是 `null`）；
 * - 多个顶层括号组（返回函数指针的函数、函数指针变量本身）：参数表到底是哪一组不确定，
 *   整条签名退回 `undefined`；
 * - 带参数的宏前缀（`SOME_EXPORT(x) void Foo()`）：宏边界无法从文本判断；
 * - C++ 尾置返回类型（`auto Foo() -> int`）：只有**以 `auto` 开头且恰好一个 `->`** 时
 *   才折成前置形式再解析；其余（如函数名里含 `->`）按括号组数量自己放弃；
 * - 带 `template <...>` 头的签名：返回类型无法从文本里可靠切出，返回类型给 `null`；
 * - 默认实参里出现无空格的 `<`（`void f(bool b = a<b)`）会被误当成模板尖括号，
 *   整条签名退回 `undefined`。宁可少给，也不要把参数切错。
 */

/** 解析结果。字段取不到时按 `PresetInput` 的口径给 `null` / 空数组，不伪造。 */
export interface SignatureInfo {
  /** 有名字的参数名（按出现顺序）。无名参数、解析不出的参数不占位。 */
  paramNames: string[];
  /** 返回类型文本（已去掉存储类与导出宏）；无法确定时为 `null`。 */
  returnType: string | null;
}

/** 无法解析时的统一返回值（每次新建，避免调用方改了共享对象）。 */
function emptyInfo(): SignatureInfo {
  return { paramNames: [], returnType: null };
}

/**
 * 「出现在标识符位置、但其实是类型词」的关键字集合（C/C++ 内置类型 + 声明说明符）。
 * 判定参数名时用它排除：`int` / `const` / `void` 不可能是参数名。
 */
const TYPE_KEYWORDS: ReadonlySet<string> = new Set([
  'void', 'bool', 'char', 'char8_t', 'char16_t', 'char32_t', 'wchar_t', 'short',
  'int', 'long', 'float', 'double', 'signed', 'unsigned', 'auto', 'const', 'volatile',
  'restrict', 'struct', 'class', 'union', 'enum', 'typename', 'template', 'decltype',
  'noexcept', 'static', 'inline', 'virtual', 'explicit', 'extern', 'constexpr',
  'consteval', 'constinit', 'friend', 'mutable', 'register', 'thread_local',
  'override', 'final', 'function', 'readonly', 'keyof', 'typeof', 'infer', 'never',
  'unknown', 'any', 'number', 'string', 'boolean', 'symbol', 'object', 'bigint',
  'this',
]);

/** 能独立构成「参数确实有类型」的证据的内置类型词（用于区分「有名字的参数」与「无名参数」）。 */
const BUILTIN_TYPE_WORDS: ReadonlySet<string> = new Set([
  'void', 'bool', 'char', 'char8_t', 'char16_t', 'char32_t', 'wchar_t', 'short',
  'int', 'long', 'float', 'double', 'signed', 'unsigned', 'auto',
]);

/**
 * 出现在返回类型前面、但本身**不是**返回类型的词：剥掉后才轮到真正的类型。
 * C++ 的存储类与 TS/ArkTS 的声明关键字都收进来——`function resetAll` 的类型不是
 * `function`，`async run` 的类型也不是 `async`。
 */
const STORAGE_WORDS: ReadonlySet<string> = new Set([
  'static', 'inline', 'virtual', 'extern', 'constexpr', 'consteval', 'constinit',
  'explicit', 'friend', 'mutable', 'register', 'thread_local', 'export',
  'function', 'async', 'declare', 'default', 'public', 'private', 'protected',
  'abstract', 'readonly',
]);

/** 一个标识符。用 `[A-Za-z_]\w*` 而不是 `\w+`：参数名不会以数字开头。 */
const IDENT_RE = /[A-Za-z_]\w*/g;

/**
 * 取一段文本里最后一个「可能是指标识符」的名字；没有返回 `null`。
 *
 * 只做词法，不判语义——语义判断在上面的 `nameOfParam` 里。
 */
function lastIdent(text: string): { word: string; index: number } | null {
  let found: { word: string; index: number } | null = null;
  for (const match of text.matchAll(IDENT_RE)) {
    found = { word: match[0], index: match.index ?? 0 };
  }
  return found;
}

/**
 * 找参数里的顶层单冒号（`a: string` 的那个冒号），`::` 不算。
 *
 * ArkTS / TypeScript 的参数是「名字: 类型」，从冒号处切开就能拿到名字；
 * C++ 的 `::` 是限定名分隔符，必须跳过。
 */
function topLevelColon(text: string): number {
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== ':') continue;
    if (text[i - 1] === ':' || text[i + 1] === ':') {
      i++; // 跳过整个 `::`
      continue;
    }
    return i;
  }
  return -1;
}

/**
 * 判断一个标识符是不是「参数名」，并给出名字；不是则 `null`。
 *
 * 判据（宁缺毋滥）：
 * 1. 名字不能是类型关键字；
 * 2. 名字不能紧跟在 `::` 后面（那是 `std::string` 这类限定名的尾部，不是名字）；
 * 3. 参数里必须另有「类型证据」——有内置类型词，或除名字外还有别的非关键字标识符。
 *    这排除了 `void f(Foo)`（无名参数）被误读成名字 `Foo`。
 */
function nameFromDecl(text: string): string | null {
  const last = lastIdent(text);
  if (last === null) return null;
  if (TYPE_KEYWORDS.has(last.word)) return null;
  const before = text.slice(0, last.index).trimEnd();
  if (before.endsWith('::') || before.endsWith('.')) return null;

  const ids = [...text.matchAll(IDENT_RE)].map((match) => match[0]);
  const others = ids.slice(0, -1);
  const hasBuiltin = others.some((word) => BUILTIN_TYPE_WORDS.has(word));
  const hasOtherIdent = others.some((word) => !TYPE_KEYWORDS.has(word));
  if (!hasBuiltin && !hasOtherIdent) return null;
  return last.word;
}

/**
 * 从一个参数文本里抽参数名（不含默认值与说明符）。抽不出返回 `null`。
 *
 * 依次尝试三种写法：
 * 1. 函数指针 / 函数引用参数 `void (*cb)(int)`、`void (&cb)(int)`：名字在 `(*…)` 里；
 * 2. ArkTS 类型注解 `a: string`：冒号左边就是名字；
 * 3. C/C++ 声明 `const std::string& b`、`char* argv[]`：取末尾标识符。
 */
function nameOfParam(param: string): string | null {
  const text = param.trim();
  if (text === '' || text === 'void') return null;
  if (/^\.\.\.$/.test(text)) return null; // 纯变参 `...`，没有名字

  // 1. 函数指针/引用参数：`(*cb)` 里的 cb。`(*)(int)`（无名）不会命中（需要标识符）。
  const fnPointer = /\(\s*[*&]+\s*(?:[A-Za-z_]\w*\s*::\s*)*([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\)/.exec(text);
  if (fnPointer !== null) return fnPointer[1] ?? null;

  // 2. 函数类型参数 `void cb(int)`（不带 `*` 的写法）：第一个非关键字标识符后面跟 `(`。
  for (const match of text.matchAll(/([A-Za-z_]\w*)\s*\(/g)) {
    const word = match[1] ?? '';
    if (!TYPE_KEYWORDS.has(word)) return word;
  }

  // 3. ArkTS / TypeScript 类型注解：`a: string`、`a?: string`。
  //    冒号本身就是「左边是名字」的证据，不再要求左侧另有类型词。
  const colon = topLevelColon(text);
  if (colon !== -1) {
    const left = text.slice(0, colon).trim().replace(/\?\s*$/, '').trim();
    // 解构参数 `{ a, b }: T`、`[a, b]: T` 不是单个名字，不猜。
    return /^[A-Za-z_]\w*$/.test(left) && !TYPE_KEYWORDS.has(left) ? left : null;
  }

  // 4. 普通声明：先去掉尾部数组维度（`argv[]`、`arr[3]`），再取末尾标识符。
  const withoutArray = text.replace(/(\s*\[[^\]]*\])+\s*$/, '');
  return nameFromDecl(withoutArray);
}

/**
 * 扫描顶层括号，返回第一个顶层 `(` 的下标与其配对 `)` 的下标；不合法返回 `null`。
 *
 * 「顶层」指不在任何 `(` / `<` 里。顶层的 `(` **必须恰好一个**：两个意味着这是
 * 「返回函数指针的函数」或函数指针变量，参数表到底是哪一组无法从文本确定，按
 * 保守原则整条放弃。括号/尖括号不平衡（截断、默认实参里的 `<`）同样放弃。
 */
function findTopLevelParams(text: string): { start: number; end: number } | null {
  const groups: { start: number; end: number }[] = [];
  let depth = 0;
  const angles: number[] = [];
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? '';

    if (quote !== null) {
      if (ch === '\\') i++; // 跳过转义字符
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }

    if (ch === '<') {
      // `<=` 不是模板起始；`<<` 也不会出现在签名里，一并当普通字符处理。
      if (text[i + 1] === '=') continue;
      angles.push(i);
      continue;
    }
    if (ch === '>') {
      if (text[i - 1] === '-') continue; // `->` 不是尖括号
      if (text[i + 1] === '=') continue;
      if (text[i + 1] === '>') {
        // `>>` 一次关两层（`vector<vector<int>>`）。
        if (angles.length < 2) return null;
        angles.pop();
        angles.pop();
        i++;
        continue;
      }
      if (angles.length === 0) return null; // 孤立的 `>`：不是模板（可能是 `a > b`）
      angles.pop();
      continue;
    }

    if (ch === '(') {
      if (depth === 0 && angles.length === 0) {
        if (groups.length > 0) return null; // 第二个顶层括号组：有歧义
        depth = 1;
        groups.push({ start: i, end: -1 });
        continue;
      }
      depth++;
      continue;
    }
    if (ch === ')') {
      depth--;
      if (depth < 0) return null;
      if (depth === 0) {
        const group = groups[groups.length - 1];
        if (group !== undefined) group.end = i;
      }
      continue;
    }
  }

  if (depth !== 0 || angles.length !== 0) return null; // 截断或不平衡
  const group = groups[0];
  return group === undefined || group.end === -1 ? null : group;
}

/** 去掉签名尾部的 `;`、`= default / = 0 / = delete` 与限定符；改坏时返回 `null`。 */
function stripTrailingDecorations(text: string): string | null {
  let core = text.trim();
  for (;;) {
    const before = core;
    core = core.replace(/\s*;\s*$/, '');
    core = core.replace(/\s*=\s*(?:default|delete|0)\s*$/, '');
    core = core.replace(
      /\s+(?:const|volatile|override|final|noexcept(?:\s*\([^()]*\))?|throw\s*\([^()]*\)|&&|&)\s*$/,
      '',
    );
    // `requires ...`（C++20）无法在文本层面确定边界，直接放弃。
    if (/\srequires\s/.test(core)) return null;
    if (core === before) return core;
    if (core === '') return null;
  }
}

/**
 * C++ 尾置返回类型 `auto Foo(int a) -> int` → 改写成前置形式 `int Foo(int a)`。
 *
 * 只在**以 `auto` 开头**（允许前面有存储类）且**恰好一个** `->` 时改写：`operator->`
 * 这类名字里也含 `->`，不先认 `auto` 就会把声明改坏。其余原样返回，让后面的解析按
 * 括号组数量自己放弃。
 */
function foldTrailingReturnType(text: string): string {
  const autoHead = /^\s*(?:(?:static|inline|constexpr|virtual|explicit|extern)\s+)*auto\b/.exec(text);
  if (autoHead === null) return text;
  const at = text.indexOf('->');
  if (at === -1 || text.indexOf('->', at + 2) !== -1) return text;
  // `auto Count(int n) -> size_t`：`before` 是 `auto Count(int n)`，`after` 是 `size_t`。
  const before = text.slice(0, at).trim().replace(/^\s*auto\b\s*/, '');
  const after = text.slice(at + 2).trim();
  if (before === '' || after === '') return text;
  return `${after} ${before}`;
}

/**
 * 从函数声明的前半段（`void Foo` / `Result<T> Bar` / `A::B::Baz`）求返回类型。
 *
 * - 去掉调用约定/存储类（`static int` → `int`）与全大写导出宏（`RS_EXPORT void` → `void`）；
 * - 构造/析构/运算符的返回类型由语言规则隐含，返回 `null`（参数仍然可用）。
 */
function returnTypeOf(prefix: string): string | null {
  if (/\boperator\b/.test(prefix)) return null;
  // `template <...>` 头与返回类型之间的边界靠不住（`template <typename T> T F` 里
  // 两个 `T` 形影不离），只取参数、不给返回类型。
  if (/^\s*template\b/.test(prefix)) return null;
  // 末尾是函数名（可带限定名 `A::B::Foo`），前面是返回类型。
  const match = /^(.*?)([A-Za-z_]\w*(?:\s*::\s*[A-Za-z_]\w*)*)\s*$/.exec(prefix);
  if (match === null) return null;
  const head = (match[1] ?? '').trim();
  if (head === '' || head.endsWith('~') || head.endsWith(')') || head.endsWith(']')) return null;

  let tokens = head.split(/\s+/).filter((token) => token !== '');
  while (tokens.length > 0) {
    const first = tokens[0] ?? '';
    // 导出宏：全大写（允许数字与下划线），如 `RS_EXPORT` / `RSB_EXPORT` / `DRAWING_API`。
    if (STORAGE_WORDS.has(first) || /^[A-Z][A-Z0-9_]*$/.test(first)) {
      tokens = tokens.slice(1);
      continue;
    }
    break;
  }
  const type = tokens.join(' ').trim();
  if (type === '') return null;
  // TS/ArkTS 的 `function` / `async function` 只是声明前缀，没有返回类型。
  if (type === 'function' || type === 'async function') return null;
  // 返回类型里不该再有括号：`decltype(x) Foo` 的边界太脆，退回不猜。
  if (/[()]/.test(type)) return null;
  return type;
}

/** 把一个参数文本清洗成「去掉默认值与前后空白」的形式。 */
function cleanParam(raw: string): string {
  let text = raw.trim();
  // 去掉默认实参：顶层 `=` 之后的部分（`= 0`、`= nullptr`、`= {}` …）。
  let angle = 0;
  let depth = 0;
  let quote: '"' | "'" | null = null;
  let cut = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? '';
    if (quote !== null) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '<') angle++;
    else if (ch === '>') angle = Math.max(0, angle - 1);
    else if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === '=' && angle === 0 && depth === 0) {
      const next = text[i + 1] ?? '';
      const prev = text[i - 1] ?? '';
      // `==` / `!=` 是运算符，不是默认值分隔符；参数里出现顶层比较运算说明这不是一个
      // 正常的形参声明（多半是解析错的残片），整条参数按「抽不出」处理。
      if (next === '=' || prev === '!' ) return '';
      if (prev !== '=' && prev !== '<' && prev !== '>') {
        cut = i;
        break;
      }
    }
  }
  if (cut !== -1) text = text.slice(0, cut).trim();
  return text;
}

/**
 * 解析签名，返回能有把握确定的参数名与返回类型。
 *
 * 只有**恰好一个顶层括号组**的签名会被解析；其余（函数指针变量、返回函数指针的
 * 函数、截断）一律返回 `{ paramNames: [], returnType: null }`，由调用方兜底。
 */
export function parseSignature(signature: string | null | undefined): SignatureInfo {
  if (typeof signature !== 'string') return emptyInfo();
  // 签名可能跨行（`function_definition` 的起止区间），统一压成单行再解析。
  const flat = signature.replace(/\s+/g, ' ').trim();
  if (flat === '') return emptyInfo();

  const core = stripTrailingDecorations(flat);
  if (core === null || core === '') return emptyInfo();

  // 尾置返回类型先折成前置形式，后面的括号组扫描只面对一种形态。
  const normalized = foldTrailingReturnType(core);

  const group = findTopLevelParams(normalized);
  if (group === null) return emptyInfo();

  const prefix = normalized.slice(0, group.start).trim();

  // 括号组之后只允许 ArkTS/TS 的返回类型注解 `: Promise<void>`（尾置返回类型已在上面折走）。
  let returnType = returnTypeOf(prefix);
  const suffix = normalized.slice(group.end + 1).trim();
  if (suffix !== '') {
    if (suffix.startsWith(':') && !suffix.startsWith('::')) {
      const annotated = suffix.slice(1).trim();
      returnType = annotated === '' ? null : annotated;
    } else {
      return emptyInfo();
    }
  }

  const paramText = core.slice(group.start + 1, group.end);
  const paramNames: string[] = [];
  if (paramText.trim() !== '' && paramText.trim() !== 'void') {
    // 按顶层逗号切分：括号/尖括号里的逗号属于类型（`void (*cb)(int, int)`）。
    let depth = 0;
    let angle = 0;
    let start = 0;
    for (let i = 0; i <= paramText.length; i++) {
      const ch = paramText[i] ?? '';
      if (ch === '<') angle++;
      else if (ch === '>') angle = Math.max(0, angle - 1);
      else if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
      const atEnd = i === paramText.length;
      if ((atEnd || (ch === ',' && depth === 0 && angle === 0))) {
        const piece = paramText.slice(start, i);
        start = i + 1;
        const clean = cleanParam(piece);
        if (clean === '') continue;
        const name = nameOfParam(clean);
        if (name !== null) paramNames.push(name);
      }
    }
  }

  return { paramNames, returnType };
}
