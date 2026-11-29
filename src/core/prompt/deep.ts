/**
 * L2 / L3 的 prompt 组装。
 *
 * 本模块补齐 `explain.ts` 只覆盖 L0/L1 留下的缺口：面板（`src/vscode/panel.ts`）
 * 的 L0–L3 四个分区里，L2/L3 的请求此前无处可调。模板来源、system 段、字数兜底
 * 三者的唯一权威都在 `docs/design/01-content-layers.md`：
 * - system 段：§2.0（与 L0/L1 逐字相同，前缀缓存命中的前提）；
 * - user 段：§2.3（L2，本文档第 332–373 行）/ §2.4（L3，第 388–422 行），逐字抄录；
 * - 缺省值：§2.6 的变量表；
 * - 兜底裁剪：§4.2 的 3300 汉字预算（与 `explain.ts` 同一套顺序）。
 *
 * 设计纪律（与 `explain.ts` 一致）：只做纯文本拼装，不发请求、不读文件、
 * 不 import vscode。
 *
 * ## 与 `explain.ts` 的关系（三处刻意的重复，均有测试钉住）
 *
 * 1. **system 段**：`explain.ts` 的 `buildSystem()` 没有导出。这里不改它的导出面
 *    （会与其他改动冲突），改为 import 它**已导出**的两段逐字文本
 *    `P0_PREFIX_TEXT` 与 `PROJECT_BRIEF_TEXT`，用完全相同的拼接方式重建
 *    `P0 + 空行 + 项目简报`。两处必须同步：任一处改了文本，测试里
 *    「system 与 `buildExplainPrompt(...).system` 逐字相等」会立刻变红。
 * 2. **占位符替换 / 分段裁删 / 尾部按行丢弃**（`fill`、`dropSection`、
 *    `dropTailLines`）：`explain.ts` 未导出这些内部辅助函数，这里按原实现复制。
 *    复制而不是修改 `explain.ts` 的导出面，是为了不与其他正在改该文件的人冲突。
 * 3. **3300 汉字兜底**：顺序照抄 `explain.ts`（code 尾部 → 术语块 → 常量段 →
 *    调用方行），L3 额外把被调用方、邻近符号也列入可裁材料。永远是**最后**才
 *    考虑裁固定指令段——【输出】段是让模型产出合法 JSON 的唯一指令，砍掉它请求
 *    必然失败。
 */

import { countChineseChars } from '../llm/tokens.ts';
import type { CallEdge, SymbolContext } from '../types.ts';
import { P0_PREFIX_TEXT, PROJECT_BRIEF_TEXT } from './explain.ts';
import type { PromptParts } from './explain.ts';

/**
 * L2 的 user 段模板（`01` §2.3，逐字，第 332–373 行，占位符原样保留）。
 *
 * 用数组 + `join('\n')` 而不是模板字符串：原文含反引号、中文全角标点与多级缩进，
 * 放进模板字符串要转义，转义错一个字就会悄悄改掉 prompt。
 *
 * **逐字照抄的代价**：这份模板里含文档给编辑者看的批注（如「按 §2.6 的四档截断」、
 * 「否则按 §7.3 ② 计为一次未解释专名；L2 阈值 3」）。`explain.ts` 的
 * `template-hygiene.test.ts` 对 L0/L1 断言「不得含批注痕迹」，但 §2.3 的模板块本身
 * 就带着它们，且本任务要求逐字保留（一个字都不许省略或改写）。因此这里保持原样，
 * 是否清理留待设计文档层面统一处理，不在本模块单方面删。
 */
const L2_TEMPLATE: readonly string[] = [
  '【任务】解释「{{symbol_name}}」的实现为什么长这样，以及这里有什么坑。读者已经知道：',
  '- 一句话：{{layer0_text}}',
  '- 角色：{{layer1_what}} / {{layer1_why}}',
  '不要复述这两层，直接从实现的关键选择讲起。',
  '（若上面两行为空，说明读者还没看过，你要在 what 里用一句话补上"它是什么"。）',
  '',
  '【材料】',
  '符号名：{{symbol_name}}',
  '签名：{{signature}}',
  '所在文件：{{file_path}}',
  '所属类/命名空间：{{enclosing_context}}',
  '代码（只含函数体，不含签名行；若过长，按 §2.6 的四档截断，省略标记的逐字格式以 04 §4.3.1 的 A 族为准，本文不另立）：',
  '',
  '{{code_body}}',
  '',
  '直接相关的常量/宏/成员：{{related_constants}}',
  '调用方（名字）：{{callers}}',
  '被调用方（名字）：{{callees}}',
  '文件头注释（可能含设计意图）：{{file_header_comment}}',
  '',
  '【术语参考】',
  '{{glossary_block}}',
  '',
  '【硬性要求】',
  '- 总共不超过 320 个汉字（含标点）。',
  '- 结构固定为四个字段，每个字段都必须有内容：',
  '  what  ：这段代码实际做了哪几件事（按执行顺序，最多 3 件）；',
  '  why   ：每件事为什么必须这么做（对应上面的顺序）；',
  '  trap  ：一个真实存在的隐患或易错点，要写清"什么条件下触发、触发后看到什么现象"；',
  '          如果没有可靠依据，写"从当前代码看不出明确隐患"，不要硬凑；',
  '  note  ：一个新人容易误解的地方（比如"看起来像多余的一行，其实在做什么"）。',
  '- 只讲能从给定代码推出来的东西。不许引用未给出的函数实现内部逻辑。',
  '- 不加改进建议，不说"应该重构成……"。',
  '- 涉及并发/线程时，必须点名是哪条线程（主线程/渲染线程/合成线程，以材料里的实际命名为准；材料看不出就写"当前材料无法判断线程"），不许写"多线程环境下"。',
  '- 每条结论尽量带一个具体名字（函数名、变量名、常量名），不要只讲抽象道理。**点名时同句必须给中文说明**（否则按 §7.3 ② 计为一次未解释专名；L2 阈值 3）。',
  '- 不重复签名、不罗列参数含义。',
  '',
  '【输出】只输出 JSON：',
  // terms 的写法必须带「只能从【术语参考】逐字挑选」这句约束。
  // 实测（2026-11-29）：只写 `["..."]` 时，模型会自由编造函数名/自由文本
  // （如 ["HgmCore::Instance","GetFrameRateMgr",…] 或 ["holder","共享指针"]），
  // 全部被 resolveTerms 静默丢弃，L2 原生合法率只有 12.5%；补上这句后同一符号
  // 立刻从自由文本变成 ["surface"]。约束成本一行，收益是把整条 L2 脚注救活。
  '{"what": "...", "why": "...", "trap": "...", "note": "...", "terms": ["术语表 id，只能从上面【术语参考】里逐字挑选；没有合适的就填 []"]}',
  '',
  '【数据完整性（必须是事实，不是推测）】',
  '{{completeness_note}}',
];

/**
 * L3 的 user 段模板（`01` §2.4，逐字，第 388–422 行，占位符原样保留）。
 *
 * 第一行与第二行同属一句「读者已经知道它的角色（{{layer1_what}}），现在想把它放进
 * 整张图里」——被文档按视觉宽度断成两行。读者还没看过 L1 时（`prev.l1 === null`）
 * 的处理见 `dropReaderState`。
 */
const L3_TEMPLATE: readonly string[] = [
  '【任务】画出「{{symbol_name}}」在系统中的上下游关系与数据流向。读者已经知道它的角色',
  '（{{layer1_what}}），现在想把它放进整张图里。',
  '',
  '【材料】',
  '符号名：{{symbol_name}}',
  '所在文件：{{file_path}}',
  '所属类/命名空间：{{enclosing_context}}',
  '签名：{{signature}}',
  '代码：',
  '',
  '{{code_body}}',
  '',
  '调用方（名字 + 文件，可能不全）：{{callers}}',
  '被调用方（名字 + 文件，可能不全）：{{callees}}',
  '同文件邻近符号：{{sibling_symbols}}',
  '',
  '【术语参考】',
  '{{glossary_block}}',
  '',
  '【硬性要求】',
  '- 总共不超过 600 个汉字（含标点）。',
  '- 结构固定三个字段：',
  '  upstream  ：数据/控制在到达它之前经过了哪些环节（最多 4 个环节），每环节一句话；',
  '  itself    ：它接收什么、产出什么、有没有副作用（改状态/发消息/释放资源）——用"接收/产出/副作用"三个短句写；',
  '  downstream：它的结果被谁消费、拿去做什么（最多 3 个环节）。',
  '- 每个环节必须给出符号名，不能只写"上游模块"这种空话；**首次出现的符号名同句要有中文说明**（§7.3 ② 规则 3，L3 阈值 5；材料里的 `{{callers}}`/`{{callees}}` 名单不算模型引用的专名，见规则 4）。',
  '- 明确说明哪些环节是跨线程或跨进程的；不确定就写"无法从当前材料判断是否跨线程"。',
  '- 不许编造调用链。材料里调用方为空时，写"当前索引里没有找到调用方"，然后只写它在文件内的位置。',
  '- 不画 ASCII 图，不用箭头符号。',
  '',
  '【输出】只输出 JSON：',
  // 同 L2：不写清来源，模型会编函数名。见上面 L2 模板处的实测说明。
  '{"upstream": "...", "itself": "...", "downstream": "...", "terms": ["术语表 id，只能从上面【术语参考】里逐字挑选；没有合适的就填 []"]}',
  '',
  '【数据完整性（必须是事实，不是推测）】',
  '{{completeness_note}}',
];

/**
 * user 段汉字数上限（`01` §4.2 / `05` §1 的 3300 汉字兜底）。
 *
 * 与 `explain.ts` 的同名常量取值一致。导出供测试断言，避免测试里再写一个魔数。
 */
export const USER_CHINESE_BUDGET = 3300;

/** 缺省值（`01` §2.6 变量表）。 */
const NO_SIGNATURE = '（无签名）';
const GLOBAL_SCOPE = '全局';
const NO_CONSTANTS = '（无）';
const NO_CALLERS = '（未找到）';
const NO_SIBLINGS = '（无）';
const NO_FILE_HEADER = '（无）';
const NO_GLOSSARY = '（本次无）';

/**
 * ArkTS 等「调用关系不可用」的语言，`degraded.callers` 在运行时会给出 `'disabled'`
 * （`src/core/parse/arkts.ts` 的 `toArktsContextShape`，对应 `01` §6.5 的「L3 直接置灰」）。
 * 此时把调用方 / 被调用方两行填成这句，而不是「（未找到）」——「没查成」与
 * 「这个语言不支持查」是两种事实，不能混。
 *
 * 注意：`SymbolContext.degraded.callers` 的静态类型目前不含 `'disabled'`（见
 * `src/core/types.ts` 的 `Degraded`）。这里按 `string` 比较，既能在接线段把它
 * 透传进来时生效，也不必改 `types.ts` 的类型（本任务不允许改它）。
 */
const CALLERS_DISABLED = '（当前语言暂不支持调用关系）';

/**
 * L2 在读者还没看过 L1 时，把 `- 角色：{{layer1_what}} / {{layer1_why}}` 收成
 * `- 角色：`。
 *
 * 不整行删除：L2 模板自带「若上面两行为空，说明读者还没看过…」兜底句，它依赖
 * 「两行还在、只是为空」；删行会让「上面两行」指向不存在的内容。但两个空占位符
 * 之间的 ` / ` 分隔符要一起去掉，否则留下一个悬空的斜杠，模型会去猜它两侧是什么。
 */
function collapseEmptyRoleLine(lines: string[]): void {
  const index = lines.findIndex((line) => line.startsWith('- 角色：{{layer1_what}} / {{layer1_why}}'));
  if (index >= 0) lines[index] = '- 角色：';
}

/** 从上层引导句里识别「读者已经知道它的角色」这一小节（L3 第一行行尾）。 */
const READER_STATE_SUFFIX = '读者已经知道它的角色';

/** 可裁材料。`null` 与字符串语义不同：`null` = 没拿到 / 裁剪掉了 → 整行删除。 */
interface Material {
  /** 代码段正文；`null` 时连「代码：」标签与空行一起删。 */
  code: string | null;
  /** 术语块（已归一化，非空）。 */
  glossary: string;
  /** 常量段（仅 L2）；`null` 时删「直接相关的常量/宏/成员：」整行。 */
  constants: string | null;
  /** 调用方取值；`null` 时删该行。 */
  callers: string | null;
  /** 被调用方取值；`null` 时删该行。 */
  callees: string | null;
  /** 同文件邻近符号（仅 L3）；`null` 时删该行。 */
  siblings: string | null;
  /** 文件头注释（仅 L2）。按 §2.6 空则填「（无）」，总非空。 */
  header: string;
  /** 数据完整性段正文；`null` 时连小标题一起删。 */
  note: string | null;
}

/** 读者已经看过的上层内容（`01` §2.3 / §2.4 的 `{{layer0_text}}` / `{{layer1_*}}`）。 */
export interface PrevLayers {
  /** L0 的一句话；没生成过为 `null`。 */
  l0: string | null;
  /** L1 的 what/why；没看过为 `null`。 */
  l1: { what: string; why: string } | null;
}

/** 占位符 → 实参。用 `split/join`，避免 `$` 被当成正则替换模式。 */
function fill(template: string, values: Readonly<Record<string, string>>): string {
  let out = template;
  for (const [key, value] of Object.entries(values)) {
    out = out.split(`{{${key}}}`).join(value);
  }
  return out;
}

/** 删除 `anchor` 所在的整行（不含相邻空行）。用于「标签与取值同一行」的材料行。 */
function dropLine(lines: string[], anchor: string): void {
  const index = lines.findIndex((line) => line.includes(anchor));
  if (index >= 0) lines.splice(index, 1);
}

/**
 * 删除 `anchor` 所在的那一段：锚点行、紧随其后的取值行、以及它**前面那个空行**
 * （若相邻行确实是空行）。
 *
 * 与 `explain.ts` 的同名函数逐字一致（那处未导出，故复制；两处必须同步）。为什么
 * 连前面的空行一起删：模板各段之间靠一个空行分隔，只删内容会留下「空行 + 空行」
 * 的缝，或让下一段贴着上一段。
 */
function dropSection(lines: string[], anchor: string, withValue: boolean): void {
  const index = lines.findIndex((line) => line.includes(anchor));
  if (index < 0) return;
  const hasLeadingBlank = index > 0 && lines[index - 1] === '';
  lines.splice(index, withValue ? 2 : 1);
  if (hasLeadingBlank) lines.splice(index - 1, 1);
}

/**
 * 从尾部按行丢弃，直到丢掉的汉字数不少于 `needed`。返回丢掉的汉字数。
 *
 * 与 `explain.ts` 一致：只丢整行，因为截在行中间会把一行代码切成半句，模型读到
 * 残句会去补全，那就是编造。
 */
function dropTailLines(lines: string[], needed: number): number {
  let removed = 0;
  while (lines.length > 0 && removed < needed) {
    removed += countChineseChars(lines.pop() ?? '');
  }
  return removed;
}

/** `system` 段：P0 + 空行 + 项目简报，与 `explain.ts` 的 `buildSystem()` 逐字相同。 */
function buildSystem(): string {
  // 不能 import explain.ts 的 buildSystem（未导出）。用两个已导出的逐字常量按同一
  // 方式拼：explain.ts 内部是 `${P0_PREFIX.join('\n')}\n\n${PROJECT_BRIEF.join('\n')}`，
  // 而 P0_PREFIX_TEXT / PROJECT_BRIEF_TEXT 就是这两次 join 的结果，故拼接后逐字相等。
  return `${P0_PREFIX_TEXT}\n\n${PROJECT_BRIEF_TEXT}`;
}

/** 常量渲染（仅 L2）：`名字 = 值` 每行一条；空集合 → `（无）`。与 `explain.ts` 同口径。 */
function renderConstants(ctx: SymbolContext): string {
  if (ctx.relatedConstants.length === 0) return NO_CONSTANTS;
  return ctx.relatedConstants.map((item) => `${item.name} = ${item.value}`).join('\n');
}

/**
 * 调用方 / 被调用方渲染（L2、L3 都用）。返回 `null` 表示「没查成」→ 整行删除。
 *
 * 取值口径把 `01` §2.6 的缺省表落到 `SymbolContext` 的 `null` / `[]` 区分上，
 * 与 `explain.ts` 的 `renderCallers` 保持同一语义（那处未导出，故复制）：
 * - 非空 → 名字列表，顿号分隔（模板写明「只有名字」，路径会挤占字数预算）。
 * - `[]`（查过确实没有）→ `（未找到）`，对应 §2.6「空则填（未找到）」。
 * - `null`（M1 恒为此值：`deferCallers` 推迟，或还没回填）→ `null`，整行删除。
 *   **不填「（未找到）」**：`null` = 没查，不是查过没有；把它说成没找到就是往
 *   prompt 里写假事实（`01` §2.6 纪律 2，`explain.test.ts` 已把这条列为最易写错的点）。
 * - 语言不支持（`degraded.callers === 'disabled'`，ArkTS，`01` §6.5）→
 *   `（当前语言暂不支持调用关系）`。这是「支持面」事实，不是「没查成」，要单列。
 */
function renderEdges(edges: CallEdge[] | null, callersState: string | undefined): string | null {
  if (callersState === 'disabled') return CALLERS_DISABLED;
  if (edges === null) return null;
  if (edges.length === 0) return NO_CALLERS;
  return edges.map((edge) => edge.name).join('、');
}

/** 同文件邻近符号（仅 L3）：`[]` → `（无）`。 */
function renderSiblings(ctx: SymbolContext): string {
  return ctx.siblingSymbols.length === 0 ? NO_SIBLINGS : ctx.siblingSymbols.join('、');
}

/**
 * 读 `degraded.callers` 并收宽成 `string`。
 *
 * `SymbolContext.degraded.callers` 的静态类型是 `'ok' | 'failed' | 'l1' | 'deferred'`，
 * 不含运行时 ArkTS 会给出的 `'disabled'`（见 `src/core/types.ts` 的 `Degraded`）。
 * 用 `as string | undefined` 显式收宽后，`renderEdges` 里与 `'disabled'` 的比较才是
 * 合法的运行时判断；不改 `types.ts` 的类型，因为本任务不允许改它，且那种改动会
 * 牵动 parse 层的所有构造点。
 */
function callersState(ctx: SymbolContext): string | undefined {
  return ctx.degraded?.callers as string | undefined;
}

/** 文件头注释（仅 L2）：`null` / 纯空白 → `（无）`（`01` §2.6「空则填（无）」）。 */
function renderHeader(ctx: SymbolContext): string {
  return ctx.fileHeaderComment === null || ctx.fileHeaderComment.trim() === ''
    ? NO_FILE_HEADER
    : ctx.fileHeaderComment;
}

/** 术语块：空串 / 纯空白按「本次无」处理。 */
function normalizeGlossary(glossaryBlock: string): string {
  return glossaryBlock.trim() === '' ? NO_GLOSSARY : glossaryBlock;
}

/** 把 `degraded.notes[]` 渲染成「【数据完整性…】」段；`null` 或空数组 → 整段删。 */
function completenessNote(ctx: SymbolContext): string | null {
  if (ctx.degraded === null) return null;
  if (ctx.degraded.notes.length === 0) return null;
  return ctx.degraded.notes.join('\n');
}

/**
 * L3 在读者还没看过 L1 时，整段拿掉「读者已经知道它的角色（…），现在想把它放进
 * 整张图里」这句读者状态声明。
 *
 * 为什么不是「填空串」也不是「填一句话」：`01` §2.6 对 `{{layer1_what}}` 的缺省
 * 规则是「整行删除，不填空字符串」。L2 的模板自带「若上面两行为空…」兜底句，L3
 * 没有；若保留「读者已经知道它的角色（空）」，等于告诉模型读者看过一层它没看过的
 * 内容，会诱导模型臆造角色。删掉这条声明、只留「画出它的上下游关系」，是语义上
 * 最诚实且不往模板里塞新句子的做法。
 */
function dropReaderState(lines: string[]): void {
  const index = lines.findIndex((line) => line.includes('{{layer1_what}}'));
  if (index < 0) return;
  lines.splice(index, 1);
  const head = lines[index - 1];
  if (head !== undefined && head.endsWith(READER_STATE_SUFFIX)) {
    lines[index - 1] = head.slice(0, head.length - READER_STATE_SUFFIX.length);
  }
}

/**
 * L3【硬性要求】里有一行把 `{{callers}}` / `{{callees}}` 当作**占位符名字**引用
 * （「材料里的 `{{callers}}`/`{{callees}}` 名单不算模型引用的专名」）。这两个不是
 * 要填的值：若按值替换，调用方缺失时会渲染成 `` ``/`` `` 这种空反引号。这里把这行
 * 挑出来，替换时跳过这两个键，保持文档原文。
 */
const L3_PLACEHOLDER_NAME_LINE = '名单不算模型引用的专名';

/**
 * 按层把占位符实参表填好（多余键无害：模板里没有对应占位符就不会被替换）。
 *
 * L3 的 `{{callers}}` / `{{callees}}` 在【硬性要求】那行是占位符名字而非取值，
 * 替换前先移除这两个键，填完再靠调用方还原原文（见 `renderUser`）。
 */
function buildValues(
  layer: 'L2' | 'L3',
  ctx: SymbolContext,
  prev: PrevLayers,
  material: Material,
): Record<string, string> {
  const values: Record<string, string> = {
    symbol_name: ctx.name,
    signature: ctx.signature ?? NO_SIGNATURE,
    file_path: ctx.relPath,
    enclosing_context: ctx.enclosingContext === '' ? GLOBAL_SCOPE : ctx.enclosingContext,
    code_body: material.code ?? '',
    callers: material.callers ?? '',
    callees: material.callees ?? '',
    glossary_block: material.glossary,
    completeness_note: material.note ?? '',
    layer0_text: prev.l0 ?? '',
    layer1_what: prev.l1?.what ?? '',
    layer1_why: prev.l1?.why ?? '',
  };
  if (layer === 'L2') {
    values['related_constants'] = material.constants ?? NO_CONSTANTS;
    values['file_header_comment'] = material.header;
  } else {
    values['sibling_symbols'] = material.siblings ?? NO_SIBLINGS;
  }
  return values;
}

/**
 * 按层选模板并渲染 user 段。
 *
 * 处理顺序与 `explain.ts` 一致：先按 `null` 语义删整段，再替换占位符。顺序不能反：
 * 先替换会把占位符换成实际值，之后就找不到锚点了。
 */
function renderUser(
  layer: 'L2' | 'L3',
  ctx: SymbolContext,
  prev: PrevLayers,
  material: Material,
): string {
  const lines = [...(layer === 'L2' ? L2_TEMPLATE : L3_TEMPLATE)];

  // 代码段：`null` → 删「代码：」标签 + 空行 + 正文。
  if (material.code === null) {
    dropSection(lines, '{{code_body}}', false);
    dropSection(lines, layer === 'L2' ? '代码（只含函数体' : '代码：', false);
  }

  if (layer === 'L2') {
    // 读者没看过 L1 → 「角色」行收成空标签（保留「两行为空」的兜底语义，去掉悬空 `/`）。
    if (prev.l1 === null) collapseEmptyRoleLine(lines);
    if (material.constants === null) dropLine(lines, '直接相关的常量/宏/成员：');
    if (material.callers === null) dropLine(lines, '调用方（名字）：');
    if (material.callees === null) dropLine(lines, '被调用方（名字）：');
  } else {
    // 读者没看过 L1 → 拿掉读者状态声明（含 `{{layer1_what}}` 那两行的这一句）。
    if (prev.l1 === null) dropReaderState(lines);
    if (material.callers === null) dropLine(lines, '调用方（名字 + 文件，可能不全）：');
    if (material.callees === null) dropLine(lines, '被调用方（名字 + 文件，可能不全）：');
    if (material.siblings === null) dropLine(lines, '同文件邻近符号：');
  }

  // 数据完整性段：`null` → 连小标题一起删。
  if (material.note === null) dropSection(lines, '【数据完整性', true);

  const values = buildValues(layer, ctx, prev, material);
  return lines
    .map((line) => {
      // L3【硬性要求】那行把 `{{callers}}` / `{{callees}}` 当占位符名字引用，
      // 不是取值：跳过这两个键，保持文档原文（否则填成 `` ``/`` `` 的空反引号）。
      if (layer === 'L3' && line.includes(L3_PLACEHOLDER_NAME_LINE)) {
        const { callers: _callers, callees: _callees, ...rest } = values;
        return fill(line, rest);
      }
      return fill(line, values);
    })
    .join('\n');
}

/**
 * 组装 L2 / L3 的 prompt。
 *
 * @param layer 层名，决定用 §2.3 还是 §2.4 的模板
 * @param ctx 已取好的符号上下文（`04` §8.2）
 * @param glossaryBlock `buildGlossaryBlock` 的结果；空串回退成「（本次无）」
 * @param prev 读者已经看过的 L0 / L1；没看过为 `null`（按 §2.6 删对应行，
 *   不填空串，也不写 `undefined` / `null` 字样）
 */
export function buildDeepPrompt(
  layer: 'L2' | 'L3',
  ctx: SymbolContext,
  glossaryBlock: string,
  prev: PrevLayers,
): PromptParts {
  const material: Material = {
    code: ctx.codeBody,
    glossary: normalizeGlossary(glossaryBlock),
    constants: layer === 'L2' ? renderConstants(ctx) : null,
    // `degraded.callers` 的静态类型不含 `'disabled'`（见文件头 CALLERS_DISABLED 注释），
    // 先按 `string` 收宽，避免与 `'disabled'` 比较被判为无交集类型。
    callers: renderEdges(ctx.callers, callersState(ctx)),
    callees: renderEdges(ctx.callees, callersState(ctx)),
    siblings: layer === 'L3' ? renderSiblings(ctx) : null,
    header: renderHeader(ctx),
    note: completenessNote(ctx),
  };

  const render = (): string => renderUser(layer, ctx, prev, material);

  let user = render();
  let truncated = false;

  if (countChineseChars(user) > USER_CHINESE_BUDGET) {
    truncated = true;
    const over = (): number => countChineseChars(user) - USER_CHINESE_BUDGET;

    // 第 1 步：砍 code_body 尾部。代码在编辑器里本来就有，砍掉只是少一点材料；
    // 指令与输出格式砍掉就找不回来了，所以最后才考虑。
    if (material.code !== null) {
      const lines = material.code.split('\n');
      dropTailLines(lines, over());
      material.code = lines.length > 0 ? lines.join('\n') : null;
      user = render();
    }

    // 第 2 步：砍术语块。砍空后退回「本次无」——没有术语表时本就是合法状态。
    if (over() > 0) {
      const lines = material.glossary.split('\n');
      dropTailLines(lines, over());
      material.glossary = lines.length > 0 ? lines.join('\n') : NO_GLOSSARY;
      user = render();
    }

    // 第 3 步：砍常量段（仅 L2）。整段砍光比留空标签好：空标签会让模型以为本该有
    // 常量而去补一个（`01` §2.6 纪律 2 的原话）。
    if (over() > 0 && material.constants !== null) {
      const lines = material.constants.split('\n');
      dropTailLines(lines, over());
      material.constants = lines.length > 0 ? lines.join('\n') : null;
      user = render();
    }

    // 第 4 步：删调用方、被调用方、邻近符号行（顺序同材料在模板里的先后）。
    // 选「删行」而不是填「（未找到）」：此刻明明有内容却告诉模型没有，是把假事实
    // 写进 prompt，违反 P0 第 5 条。
    if (over() > 0 && material.callers !== null) {
      material.callers = null;
      user = render();
    }
    if (over() > 0 && material.callees !== null) {
      material.callees = null;
      user = render();
    }
    if (over() > 0 && material.siblings !== null) {
      material.siblings = null;
      user = render();
    }

    // 到这一步可裁材料已砍光，材料只剩固定文本，必然在预算内；有意不做按字符硬切
    // （会切坏【输出】段的 JSON 骨架），理由同 `explain.ts`。
  }

  return { system: buildSystem(), user, userChineseChars: countChineseChars(user), truncated };
}

/** 仅供核查用：L2 / L3 模板的逐字文本（含未替换的占位符）。 */
export const DEEP_TEMPLATES: Readonly<Record<'L2' | 'L3', string>> = Object.freeze({
  L2: L2_TEMPLATE.join('\n'),
  L3: L3_TEMPLATE.join('\n'),
});
