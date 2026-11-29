/**
 * 追问面板的**预置问题**：纯规则，不调 LLM。
 *
 * 规则来源是 `03-extension-arch.md` §4.4（第 1560–1573 行）的表格，六条来源按
 * 表格顺序取前 3 条：
 *
 * | 序号 | 来源 | 模板 |
 * |---|---|---|
 * | 1 | `L1.trap` 非空 | 「`{trap 里的名词}` 为什么是个坑？」 |
 * | 2 | 有调用方（L3 或 ctags） | 「谁调用它？在什么时机？」 |
 * | 3 | 是 `*Thread*` / `*Task*` 命名 | 「它跑在哪个线程？会不会阻塞？」 |
 * | 4 | 返回值是 `ErrCode` / `bool` | 「失败时会发生什么？谁处理错误？」 |
 * | 5 | 名字含 `Freeze` / `Lock` / `Mutex` | 「它和 XX 的锁是什么关系？」 |
 * | 6 | 兜底（总是存在） | 「如果我要改它，要注意什么？」 |
 *
 * 为什么用规则不用 LLM：`03` §4.4 的原话是「用 LLM 生成推荐问题要再花 0.8s 和一次
 * 调用，而收益只是『更贴切一点』」。预置问题是面板上的一行提示，不值得一次网关请求。
 *
 * 本文件只做字符串拼装：不读文件、不发请求、不 import vscode，也不依赖任何运行时模块。
 */

// 签名解析是纯函数、不碰 vscode，放在 core 顶层（`core/signature.ts`），本文件只调用。
import { parseSignature } from '../signature.ts';

/** 生成预置问题所需的输入。字段取不到时用 `null`，不要伪造。 */
export interface PresetInput {
  /** L1 的 trap 文本；没有则 `null`。 */
  trap: string | null;
  /** 已知调用方数量；未知为 `null`。`0` 表示查过确实没有，不生成调用方那条。 */
  callerCount: number | null;
  /** 符号名（用于 `*Thread*` / `*Task*` / Freeze / Lock / Mutex 的命名启发）。 */
  name: string;
  /** 返回类型文本（用于 `ErrCode` / `bool` 判断）；未知为 `null`。 */
  returnType: string | null;
  /** 参数名列表（用于「它和 XX 的锁是什么关系？」里填 XX）；可为空数组。 */
  paramNames: readonly string[];
  /** 符号种类，用于兜底措辞（`function` / `method` / `class` / `macro` …）。 */
  kind: string;
}

/** 表格第 6 行（兜底）的固定句式。`kind` 未知时用它，逐字对齐 `03` §4.4。 */
const FALLBACK_QUESTION = '如果我要改它，要注意什么？';

/** 最多生成几条（`03` §4.4：「取前 3 条」）。 */
const MAX_PRESETS = 3;

/**
 * 符号种类 → 中文名词，只用于兜底那条的措辞。
 *
 * 输入契约里 `kind` 写明「用于兜底措辞」，所以已知种类时把「它」具体化成
 * 「这个函数 / 这个宏」；句式（「如果我要改 X，要注意什么？」）与表格第 6 行一致。
 * 未知种类一律退回 `FALLBACK_QUESTION` 的原文，不猜。
 */
export const KIND_NOUNS: Readonly<Record<string, string>> = Object.freeze({
  function: '函数',
  method: '方法',
  class: '类',
  struct: '结构体',
  union: '联合体',
  enum: '枚举',
  enumerator: '枚举值',
  macro: '宏',
  constant: '常量',
  typedef: '类型别名',
  field: '字段',
  namespace: '命名空间',
});

/**
 * 句子切分符：中英文标点、括号、引号、空白都算边界。
 * 中文没有词间空格，靠标点断句；英文靠空白断词，两种都切在同一个集合里。
 */
const CLAUSE_DELIMITERS = /[，。；、！？：,.;:!?()（）[\]【】「」『』"'“”‘’\s]+/u;

/**
 * 句首连接词。抽主语时先剥掉它们，否则会得到「如果对象已经销毁」这种带着条件
 * 从句的整句，读起来不像一个「名词」。
 */
const LEADING_CONNECTORS: readonly string[] = [
  '如果',
  '假如',
  '若',
  '一旦',
  '当',
  '在',
  '因为',
  '由于',
  '否则',
  '但是',
  '但',
  '而且',
  '并且',
  '所以',
  '因此',
  '于是',
];

/**
 * 谓词（「X 是 / 会 / 导致 Y」里的那半截）。抽名词短语时在**第一个**谓词处截断。
 *
 * `是` 单独一条会误伤「是否」「还是」「但是」这类词，所以 `isCutPosition` 对单字
 * `是` 做一次前置字符检查（见下）。这是启发式，不追求语言学正确性。
 */
const PREDICATE = /会导致|会引起|会造成|会使得|使得|导致|造成|引起|容易|可能|会|是/u;

/** `是` 前面是这些字时，它不是谓词（是否 / 不是 / 还是 / 但是 / 总是 / 只是 …）。 */
const SHI_PREFIX_SKIP = new Set(['否', '不', '还', '但', '总', '只', '就', '可', '应', '要', '于', '是']);

/**
 * 英文里常见谓词，按「空格 + 词 + 空格」截断，避免把整句英文当名词短语。
 * 只收高频几个，够把 `buffers are dropped` 截成 `buffers`。
 */
const ENGLISH_PREDICATE = /\s+(?:is|are|was|were|will|can|may|must|should|leads?|causes?|because)\s+/i;

/** 抽出的名词短语最长多少字（题面要求：抽不出时整段 trap 截到 20 字，正常抽取也收在同一尺度）。 */
const MAX_SUBJECT_CHARS = 20;

/** 这条问题是不是「空模板」：去掉空白与标点后什么都不剩。 */
function isMeaningful(question: string): boolean {
  return question.replace(/[\s\p{P}\p{S}]/gu, '').length > 0;
}

/**
 * 从 `trap` 文本里抽出「为什么 XX 是个坑」里的 XX。
 *
 * **启发式，不保证准确**（`03` §4.4 只给了模板，没给抽取算法）：
 * 1. 按标点/空白切句，取第一个非空分句；
 * 2. 剥掉句首连接词（「如果」「当」「在」…）；
 * 3. 在第一个谓词（「会导致」「会」「是」…）处截断，取它前面的部分；
 * 4. 去掉尾部残留的「的」「了」等虚词与标点；
 * 5. 超过 20 字截到 20 字；
 * 6. 抽不出（空、纯标点、纯符号）时退回整段 `trap` 截断到 20 字；
 * 仍然抽不出（整段都没有文字）返回 `null`，调用方跳过这条来源。
 *
 * 顺序说明（`03` §4.4 表格内部两种写法不一致）：模板列写的是
 * 「`{trap 里的名词}` 为什么是个坑？」，例列写的是「为什么用实时值回写是个坑？」。
 * **本实现以模板列为准**——模板列是规范性描述，例列是给读者看的示意；而且模板列
 * 的主语在前，用户读到时先看到「哪个东西」，再看到「是个坑」，更符合中文问句习惯。
 *
 * @returns 抽出的名词短语；无法抽取时 `null`
 */
export function trapSubject(trap: string): string | null {
  const raw = trap.trim();
  if (raw === '') return null;

  // 第 1 步：取第一个非空分句。全部分句都是空（纯标点）时退回整段。
  const clause = raw.split(CLAUSE_DELIMITERS).find((part) => part.trim() !== '') ?? raw;

  // 第 2 步：剥句首连接词。循环剥，「如果在……」这类叠词也能剥干净。
  let subject = clause.trim();
  let stripped = true;
  while (stripped) {
    stripped = false;
    for (const connector of LEADING_CONNECTORS) {
      if (subject.startsWith(connector)) {
        subject = subject.slice(connector.length).trim();
        stripped = true;
        break;
      }
    }
  }

  // 第 3 步：在第一个谓词处截断。英文谓词先试（按空格定界，不会误伤中文）。
  const englishCut = ENGLISH_PREDICATE.exec(subject);
  if (englishCut !== null && englishCut.index > 0) {
    subject = subject.slice(0, englishCut.index);
  }

  const cutIndex = findPredicateIndex(subject);
  if (cutIndex > 0) subject = subject.slice(0, cutIndex);

  // 第 4 步：去掉尾部虚词与标点。
  subject = subject.replace(/[的地得了着过和与及或等\s\p{P}\p{S}]+$/gu, '').trim();

  // 第 5 步：截到 20 字，避免把一整句塞进问题。
  if (subject.length > MAX_SUBJECT_CHARS) subject = subject.slice(0, MAX_SUBJECT_CHARS);

  // 第 6 步：还抽不出就退回整段 trap（截 20 字）；整段也没有文字才算失败。
  if (!hasText(subject)) {
    const fallback = raw
      .replace(/[的地得了着过\s\p{P}\p{S}]+$/gu, '')
      .slice(0, MAX_SUBJECT_CHARS);
    return hasText(fallback) ? fallback : null;
  }

  return subject;
}

/** 在 `text` 里找第一个真谓词的位置；没有返回 -1。 */
function findPredicateIndex(text: string): number {
  let from = 0;
  for (;;) {
    PREDICATE.lastIndex = 0;
    const match = PREDICATE.exec(text.slice(from));
    if (match === null) return -1;
    const index = from + match.index;
    const isSingleShi = match[0] === '是';
    if (!isSingleShi) return index;
    const previous = index > 0 ? text.charAt(index - 1) : '';
    if (!SHI_PREFIX_SKIP.has(previous)) return index;
    // 「是否」这类假谓词：跳过继续找。
    from = index + 1;
    if (from >= text.length) return -1;
  }
}

/** 是否含至少一个中文或拉丁字母（排除纯标点、纯数字符号）。 */
function hasText(text: string): boolean {
  return /[一-鿿A-Za-z]/u.test(text);
}

/** 主语结尾是 ASCII 字母/数字时与后面的中文之间补一个空格，否则直接拼接。 */
function askWhyPit(subject: string): string {
  const last = subject.at(-1) ?? '';
  const separator = /[A-Za-z0-9_]/u.test(last) ? ' ' : '';
  return `${subject}${separator}为什么是个坑？`;
}

/** 返回值是否属于「有错误码」的类型。`bool` 单独匹配，避免被 `boolean` 之类误伤时放宽。 */
function isErrorReturnType(returnType: string | null): boolean {
  if (returnType === null) return false;
  return /\berrcode\b/i.test(returnType) || /\bbool\b/u.test(returnType);
}

/** 名字里是否带线程/任务的命名痕迹（表格写 `*Thread*` / `*Task*`，大小写不敏感更稳）。 */
function looksThreadLike(name: string): boolean {
  return /thread|task/i.test(name);
}

/** 名字里是否带锁相关词汇（表格写 `Freeze` / `Lock` / `Mutex`）。 */
function looksLockLike(name: string): boolean {
  return /freeze|lock|mutex/i.test(name);
}

/**
 * 锁那条要填的 XX：优先参数名里第一个含 lock / mutex 的；否则用第一个参数；
 * 一个参数都没有返回 `null`（此时整条跳过，不生成「它和 undefined 的锁」）。
 */
function lockPeer(paramNames: readonly string[]): string | null {
  const first = paramNames.find((param) => /lock|mutex/i.test(param));
  if (first !== undefined && first.trim() !== '') return first.trim();
  const head = paramNames[0];
  return head !== undefined && head.trim() !== '' ? head.trim() : null;
}

/** 兜底那条的措辞：已知种类说「这个函数」，未知就用表格原文的「它」。 */
function fallbackQuestion(kind: string): string {
  const trimmed = kind.trim();
  const noun = KIND_NOUNS[trimmed] ?? (/^[一-鿿]{1,4}$/u.test(trimmed) ? trimmed : null);
  return noun === null ? FALLBACK_QUESTION : `如果我要改这个${noun}，要注意什么？`;
}

/**
 * 生成预置问题，最多 3 条，按 `03` §4.4 表格的优先级顺序，去重。
 *
 * 去重按**整句文本**比较：两条来源碰巧拼出同一句话时只留先出现的那条。
 * 任何一条如果去掉标点后为空（空模板）直接丢弃，不占名额。
 * 兜底那条永远参与候选，所以**任何输入都会至少返回 1 条**。
 */
export function generatePresets(input: PresetInput): string[] {
  const candidates: string[] = [];

  // 第 1 条来源：L1 的 trap。
  if (input.trap !== null && input.trap.trim() !== '') {
    const subject = trapSubject(input.trap);
    if (subject !== null) candidates.push(askWhyPit(subject));
  }

  // 第 2 条来源：有调用方。`0` 或 `null` 都不生成（`null` 是没查到，`0` 是真没有）。
  if (input.callerCount !== null && input.callerCount > 0) {
    candidates.push('谁调用它？在什么时机？');
  }

  // 第 3 条来源：线程 / 任务命名。
  if (looksThreadLike(input.name)) {
    candidates.push('它跑在哪个线程？会不会阻塞？');
  }

  // 第 4 条来源：返回值是错误码或 bool。
  if (isErrorReturnType(input.returnType)) {
    candidates.push('失败时会发生什么？谁处理错误？');
  }

  // 第 5 条来源：名字带 Freeze / Lock / Mutex；没有参数就整条跳过。
  if (looksLockLike(input.name)) {
    const peer = lockPeer(input.paramNames);
    if (peer !== null) candidates.push(`它和 ${peer} 的锁是什么关系？`);
  }

  // 第 6 条来源：兜底，总是存在。
  candidates.push(fallbackQuestion(input.kind));

  const result: string[] = [];
  const seen = new Set<string>();
  for (const question of candidates) {
    if (!isMeaningful(question)) continue;
    if (seen.has(question)) continue;
    seen.add(question);
    result.push(question);
    if (result.length === MAX_PRESETS) break;
  }

  return result;
}

/* ------------------------------------------------------------------ */
/* 七、从面板符号生成预置问题（生产接线点）                            */
/* ------------------------------------------------------------------ */

/** 从面板符号抽取 `generatePresets` 输入时能拿到的字段。刻意用结构类型，不 import panel-model。 */
export interface PanelSymbolLike {
  /** 符号名，例如 `RSMainThread::Init` 或 `MarkNodeDirty`。 */
  name: string;
  /** 符号种类（`SymbolKind` 的字符串）；拿不到为 `undefined`。 */
  kind?: string;
  /** 副标题，形如「函数 · rs_main_thread.cpp:268」；种类缺省时从这里的中文前缀反推。 */
  subtitle?: string;
  /**
   * 定义点的签名原文（`PanelSymbol.signature`）。**可选**：只有从悬停链接打开的面板
   * 带得到；拿到时 `presetInputOf` 从中解析 `paramNames` / `returnType`（见
   * `core/signature.ts`），解析不出就退回空值，绝不猜。
   */
  signature?: string | null;
}

/**
 * 副标题里的种类前缀 → `kind`。
 *
 * `adapters.ts` 的 `panelSymbolOf` 写的是「符号 · path:line」，不带种类；但**设计上**
 * 面板副标题允许「函数 · …」（`panel-model.ts` 的 `PanelSymbol.subtitle` 注释即以它
 * 为例）。所以这里做一次兜底：能从副标题读出种类就用它，读不出就是 `unknown`。
 * 只认 `presets.ts` 已有的 `KIND_NOUNS` 键，不另造词表——否则两处措辞必然漂移。
 */
const NOUN_TO_KIND: Readonly<Record<string, string>> = (() => {
  const map: Record<string, string> = {};
  for (const [kind, noun] of Object.entries(KIND_NOUNS)) map[noun] = kind;
  // 别名：副标题里偶尔写「成员函数」而不是「方法」，两者都是 C++ 的 `method`。
  map['成员函数'] = 'method';
  return Object.freeze(map);
})();

/**
 * 从副标题解析种类：取 `·` 之前那段中文前缀（「函数」「结构体」…），查表。
 * 找不到（副标题是「符号 · path:line」或为空）返回 `null`，由调用方决定退到什么。
 */
export function kindFromSubtitle(subtitle: string | undefined): string | null {
  if (subtitle === undefined) return null;
  const head = subtitle.split('·')[0]?.trim() ?? '';
  return NOUN_TO_KIND[head] ?? null;
}

/**
 * `PanelSymbolLike` → `PresetInput`。**缺数据的字段一律填 `null` / 空数组**，不猜。
 *
 * 三个来源现在的真实状态：
 * - `trap` 来自 L1 的 `why` 段，面板打开那一刻 L1 还没回来（异步），所以恒 `null`；
 * - `callerCount` 来自跨文件的调用方索引（`callers` 恒为 `null`，见 README「已知限制 1」）；
 * - `returnType` / `paramNames` 来自 `signature`：从悬停链接打开面板时带得到（悬停侧
 *   本来就从 `ExplainResult.ctx.signature` 拿到了），**解析不出就退回空**，不猜
 *   （`core/signature.ts` 的保守原则）。
 *
 * 因此「谁调用它」「坑点」两条仍不会出现，但种类、返回值、参数名三条现在能生效。
 * **不伪造** `callerCount: 1` 或 `paramNames: ['mutex']` 只为了让某条模板出现
 * （那会让用户以为有调用关系、以为名里有锁）。
 */
export function presetInputOf(symbol: PanelSymbolLike): PresetInput {
  const kind = typeof symbol.kind === 'string' && symbol.kind.trim() !== ''
    ? symbol.kind.trim()
    : kindFromSubtitle(symbol.subtitle) ?? 'unknown';
  // 签名解析失败时 `parseSignature` 自带返回空值，这里不再重复判断。
  const { paramNames, returnType } = parseSignature(symbol.signature ?? null);
  return {
    trap: null,
    callerCount: null,
    name: symbol.name,
    returnType,
    paramNames,
    kind,
  };
}

/**
 * **面板打开符号时要调用的那一句**：从符号直接生成 ≤3 条预置问题。
 *
 * 存在的意义是把「`PanelSymbolLike` → `PresetInput` → `generatePresets`」这条两段式
 * 收成一个不会漏接的入口——`panel.ts` 的 `showSymbol` 没有传 `presets` 时就调它。
 * 与 `generatePresets` 的关系是「默认输入构造器」：需要更贴切的输入（拿到了 L1 trap、
 * 调用方数量）的调用方仍然直接调 `generatePresets`。
 */
export function presetsForSymbol(symbol: PanelSymbolLike): string[] {
  return generatePresets(presetInputOf(symbol));
}
