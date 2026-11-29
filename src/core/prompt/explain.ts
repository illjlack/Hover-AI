/**
 * 组装请求的 `system` / `user` 两段文本。
 *
 * 本文件只做**纯文本拼装**：不发请求（注入 `max_tokens` 是 doc 03 的 LLM 客户端
 * 的事，见 `01` §2.0 纪律 1）、不读文件、不 import vscode。输入是已经取好的
 * `SymbolContext` 与选好的术语块，输出是两段字符串加一个字数统计。
 *
 * 三段来源，逐字抄自设计文档，**任何改写都算违反契约**：
 * - `P0_PREFIX`：`01` §2.0 的「P0：公共前缀」。放 `system` 最前面，逐字不变，
 *   以便命中网关的前缀缓存（实测要求稳定前缀 ≥128 token）。
 * - `PROJECT_BRIEF`：`01` §2.0 的「项目简报」。放 P0 之后，同样逐字不变。
 * - `L0_TEMPLATE` / `L1_TEMPLATE`：`01` §2.1 / §2.2 的 user 段模板。这里保留
 *   `{{占位符}}` 原样存成数组，再由 `renderUser` 按 `01` §2.6 的三条纪律替换，
 *   目的是让"模板本身"能逐行比对文档（改一个字会立刻暴露）。
 *
 * 模板里有一个**不是变量**的占位符：L0 的 `{{能观察到的事实}}`。它不在 `01` §2.6
 * 的变量表里，是写给**模型**的填空示范（"直接说『从代码看，它 X』"），所以这里
 * 保持原样不替换——替换掉它，这条指令就没了主语。
 *
 * **M1 的取舍（3300 汉字兜底，`05` §1 / `01` §4.2）**：拼好的 user 段超过 3300
 * 汉字时截尾部。截断顺序是「先砍 `code_body` 的尾部，再砍术语块，再砍常量段，
 * 再删调用方行，最后材料退化成三行」，**永远不砍「【输出】」段**——那一段是让模型
 * 输出合法 JSON 的唯一指令，砍掉它等于让请求必然失败。为什么优先砍代码：代码在
 * prompt 里是可再取的（用户悬停的符号本身就在编辑器里），而指令和格式一旦缺失
 * 就补不回来。`code_body` 的常规截断由 `04` §4.3 的四档负责，这里的兜底只是
 * 防御性的第二道闸，正常输入不会触发。
 */

import { countChineseChars } from '../llm/tokens.ts';
import type { SymbolContext } from '../types.ts';

/**
 * P0 公共前缀（`01` §2.0，逐字）。
 *
 * 用数组 + `join('\n')` 而不是模板字符串：原文里有反引号（```）与多级缩进，
 * 放进模板字符串要转义反引号和 `${`，转义错一个字就会悄悄改掉 prompt。
 */
const P0_PREFIX: readonly string[] = [
  '你是 OpenHarmony 图形栈（graphic_2d / Rosen 渲染框架）的代码讲解员。',
  '',
  '【读者是谁】',
  '一个刚入职的工程师，零项目基础。他：',
  '- 会写 C++，认识语法，但不认识本项目任何类名、线程模型、IPC 机制；',
  '- 不知道 RenderService 是什么，不知道 Surface、Buffer、VSync 在这套系统里特指什么；',
  '- 读代码时每句话都要问"这东西为什么存在"；',
  '- 看不懂缩写，看不懂内部代号（如 RS、RSB、HGM、DVSync）。',
  '',
  '【输出纪律（违反任意一条，输出即判为失败）】',
  '1. 只输出一个 JSON 对象，不加任何解释文字，不用 ``` 代码围栏包裹。',
  '2. 严格遵守本层给定的字数上限（按汉字计，标点也算）。宁可少说，不许超出。',
  '3. 不使用表格、标题（#）、编号列表、代码块、链接。',
  '4. 不复述函数签名、参数类型、返回值类型——编辑器已经显示了。复述即浪费字数。',
  '5. 不臆测。凡是给定材料里看不出来的（调用方、设计动机、历史原因），不写；确实重要时，',
  '   写"当前材料无法判断"。绝不编造具体函数名、文件名、行号。',
  '6. 不使用术语表未列出的专有名词、缩写、内部代号。要表达某个概念而术语表里没有时，',
  '   用"它做什么/它导致什么"来描述，不要用它的名字。',
  '   （代码标识符按第 8 条处理：可以点名，但同句必须给中文说明；缩写与内部代号仍禁用。）',
  '7. 句子短，主谓宾齐全，一句话只讲一件事。不用修辞、不用比喻——比喻只允许出现在',
  '   术语表提供的定义里，不自己造。',
  '8. 中文输出。代码标识符保持原文，但每个标识符后要跟一句中文说明它指什么。',
  '   若字数上限不允许（尤其 40 字那一层），就**删掉这个标识符**，改用"它"或"这块内存"，',
  '   不要为了提名字而牺牲解释。',
];

/**
 * 项目简报（`01` §2.0，逐字）。
 *
 * 只写不随版本变的架构描述（客户端/服务端两段式、Surface/Buffer 语义、VSync 概念、
 * NodeId 跨进程指代），**不写具体类名、不写线程数**——`01` §2.0 的 Q5 取舍：写死的
 * 线程划分会随版本腐烂，且错一次会污染全部回答。
 */
const PROJECT_BRIEF: readonly string[] = [
  '【项目背景（稳定事实，不必质疑）】',
  '- 项目：OpenHarmony 图形栈 foundation/graphic/graphic_2d，C++17，GN 构建。',
  '- 渲染是"客户端-服务端"两段式：应用侧在客户端进程里描述要画的东西 → 通过 IPC 把一次',
  '  改动打包发给服务端进程 → 服务端组织成绘制命令 → 交给 GPU 或硬件合成器上屏。',
  '  两端各有自己的数据结构，跨进程靠 ID 指代同一个对象。',
  '- 服务端内部按"处理逻辑 / 生成并执行绘制 / 提交合成上屏"分工，分布在多个线程上。',
  '  线程的具体划分与命名随版本演进，**本简报不给出线程名与线程数**；讲到线程时以材料里的',
  '  调用点为准，材料看不出就写"当前材料无法判断线程"。',
  '- 节点（Node）在客户端和服务端各有一份；NodeId 用来跨进程指代同一个节点。',
  '- Surface 是"一块可以被绘制、随后交给屏幕显示的图像内存"；Buffer 是这块内存里的具体一帧。',
  '- VSync 是屏幕的刷新节拍信号，所有上屏动作要挂在节拍上。',
  '- 该仓库代码风格：单行不超过 120 字符，函数不超过 50 个非空非注释行，魔法数字必须具名。',
];

/** L0 的 user 段模板（`01` §2.1，逐字，占位符原样保留）。 */
const L0_TEMPLATE: readonly string[] = [
  '【任务】用一句话说清「{{symbol_name}}」是什么。读者完全不认识它。',
  '',
  '【材料】',
  '符号名：{{symbol_name}}',
  '种类：{{symbol_kind}}',
  '所在文件：{{file_path}}',
  '所在模块的角色：{{module_role}}',
  '签名：{{signature}}',
  '代码：',
  '',
  '{{code_body}}',
  '',
  '【术语参考（这些词你可以直接用，用户会看到对应解释）】',
  '{{glossary_block}}',
  '',
  '【硬性要求】',
  '- 总共不超过 40 个汉字（含标点）。',
  '- 必须是一句能独立读懂的话，不要以"这是一个用于……的……"开头，这种句式对新人等于没说。',
  '- 优先说"它让什么事情发生"，其次说"它是什么东西"。',
  '- 不提任何调用方、不提性能、不提历史原因、不评价好坏。',
  '- 如果它是宏或常量，说清它控制的是什么行为，而不是它的值。',
  '- 如果代码不足以判断用途，直接说"从代码看，它{{能观察到的事实}}"，不要猜。',
  '',
  '【输出】只输出 JSON：',
  '{"text": "一句话", "terms": ["用到的术语表 id"]}',
  '',
  '【数据完整性（必须是事实，不是推测）】',
  '{{completeness_note}}',
];

/** L1 的 user 段模板（`01` §2.2，逐字，占位符原样保留）。 */
const L1_TEMPLATE: readonly string[] = [
  '【任务】解释「{{symbol_name}}」在当前项目流程中扮演的角色。',
  '读者已经在上一行看过一句"它是什么"的简介（那句话不在你这里，也不用猜它怎么写）。',
  '你要往下讲一层：它在这条流程里干什么活、不干会出什么事。',
  '不要写成"这是一个用于……的函数"这种定义句，要写成"它让什么发生"。',
  '',
  '【材料】',
  '符号名：{{symbol_name}}',
  '种类：{{symbol_kind}}',
  '所在文件：{{file_path}}',
  '所在模块的角色：{{module_role}}',
  '所属类/命名空间：{{enclosing_context}}',
  '签名：{{signature}}',
  '代码：',
  '',
  '{{code_body}}',
  '',
  '直接相关的常量/宏：',
  '{{related_constants}}',
  '',
  '谁调用它（只有名字，没有代码）：{{callers}}',
  '',
  '【术语参考】',
  '{{glossary_block}}',
  '',
  '【硬性要求】',
  '- 总共不超过 120 个汉字（含标点）。what 与 why 各不超过 60 字。',
  '- 必须包含两层意思，缺一不可：',
  '  (1) 它做的那件事，在整条流程里对应哪一步；',
  '  (2) 如果不做这件事，会出现什么可观察的后果（画面怎样、数据怎样、会不会崩）。',
  '- 最多提到 2 个其他符号名，且每个都要紧跟一句"它是什么"。',
  '- 不解释实现细节（循环怎么写、用了什么容器）；那是下一层的事。',
  '- 不说"这是一个重要的函数"这类空话。每一句都要有信息量。',
  '- 如果材料里没有调用方信息，就只讲角色和后果，不要编造"它被 XX 调用"。',
  '',
  '【输出】只输出 JSON：',
  '{"what": "它做的那件事", "why": "不做会怎样", "terms": ["用到的术语表 id"]}',
  '',
  '【数据完整性（必须是事实，不是推测）】',
  '{{completeness_note}}',
];

/**
 * user 段汉字数上限（`01` §4.2 的 3300 汉字预算，`05` §1 的兜底断言）。
 *
 * 比的是**汉字数**而不是总字符数：设计给的是汉字预算（≈3300 汉字≈3300 token，
 * 按 1 汉字≈1 token 估），代码里的 ASCII 字符按 1/3.5 token 计，混在一起算会让
 * 代码多的符号被误判超预算。
 */
const USER_CHINESE_BUDGET = 3300;

/** 缺省值（`01` §2.6 变量表 + 本任务派单）。 */
const NO_SIGNATURE = '（无签名）';
const UNKNOWN_MODULE_ROLE = '所属模块未知';
const GLOBAL_SCOPE = '全局';
const NO_CONSTANTS = '（无）';
const NO_CALLERS = '（未找到）';
const NO_GLOSSARY = '（本次无）';

/** 组装结果（契约 §4.3）。 */
export interface PromptParts {
  /** P0 公共前缀 + 项目简报（逐字稳定）。 */
  system: string;
  /** 按 `01` §2.1 / §2.2 模板填好占位符的 user 段。 */
  user: string;
  /** 拼好的 user 段汉字数（`05` §1 的兜底断言：≤3300，超出记 warn 并截尾部）。 */
  userChineseChars: number;
  /**
   * 是否因超出 3300 汉字兜底预算而截断过。
   *
   * **这是契约 §4.3 之外新增的可选字段**，理由：`05` §1 要求"超出记 `warn`"，
   * 但本模块不持有 logger（契约只给了 3 个入参），无法自己记日志。把事实暴露给
   * 编排层（T10 的 `src/core/explain.ts`）由它 `logger.warn` 是最小侵入的做法。
   * 设为可选，不读它的调用方不受影响。
   */
  truncated?: boolean;
}

/**
 * 一处可裁材料。`null` 与空串**语义不同**（`01` §2.6 纪律 2）：
 * - `null` = 没拿到 / 裁剪掉了 → 整行（连标签）删除；
 * - `''` = 查过但为空 → 保留标签并填「（未找到）」/「（无）」。
 */
interface Material {
  /** 代码段正文；`null` 时连「代码：」标签与空行一起删。 */
  code: string | null;
  /** 术语块文本（已归一化，非空）。 */
  glossary: string;
  /** 常量段正文；`null` 时连「直接相关的常量/宏：」标签一起删。 */
  constants: string | null;
  /** 调用方取值；`null` 时整行（连标签）删除。 */
  callers: string | null;
  /** 数据完整性段正文；`null` 时连小标题一起删。 */
  note: string | null;
}

/** 占位符 → 实参的替换表。用 `split/join` 而不是正则，避免 `$` 之类被当成替换模式。 */
function fill(template: string, values: Readonly<Record<string, string>>): string {
  let out = template;
  for (const [key, value] of Object.entries(values)) {
    out = out.split(`{{${key}}}`).join(value);
  }
  return out;
}

/**
 * 删除 `anchor` 所在的那一段：锚点行、紧随其后的取值行、以及它**前面那个空行**
 * （若相邻行确实是空行）。
 *
 * 为什么连前面的空行一起删：模板各段之间靠**一个空行**分隔；只删内容会留下
 * 「空行 + 空行」的缝，或让下一段贴着上一段。删掉前导空行后，剩下的那个空行
 * 正好充当新的分隔符，与设计文档的观感一致。
 *
 * `withValue=false` 用于调用方那行——取值和标签在同一行，没有独立取值行。
 */
function dropSection(lines: string[], anchor: string, withValue: boolean): void {
  const index = lines.findIndex((line) => line.includes(anchor));
  if (index < 0) return;
  const hasLeadingBlank = index > 0 && lines[index - 1] === '';
  lines.splice(index, withValue ? 2 : 1);
  if (hasLeadingBlank) lines.splice(index - 1, 1);
}

/** `system` 段：P0 + 空行 + 项目简报，两段都逐字取自 `01` §2.0。 */
function buildSystem(): string {
  return `${P0_PREFIX.join('\n')}\n\n${PROJECT_BRIEF.join('\n')}`;
}

/**
 * 按层选模板并渲染 user 段。
 *
 * 处理顺序：先按 `null` 语义删整段，再替换占位符。顺序不能反：先替换会把占位符
 * 换成实际值，之后就找不到锚点了。
 */
function renderUser(layer: 'L0' | 'L1', ctx: SymbolContext, material: Material): string {
  const lines = [...(layer === 'L0' ? L0_TEMPLATE : L1_TEMPLATE)];

  // 代码段：`null` → 删「代码：」+ 空行 + 正文（连标签一起删，`01` §2.6 纪律 2）。
  if (material.code === null) {
    dropSection(lines, '{{code_body}}', false);
    // 上面的删除只带走正文行，`代码：` 与它后面的空行还在，单独再删。
    dropSection(lines, '代码：', false);
  }

  // 常量段：`null`（只可能来自兜底裁剪）→ 删标签 + 取值。
  if (layer === 'L1' && material.constants === null) {
    dropSection(lines, '直接相关的常量/宏：', true);
  }

  // 调用方行：`null` → 整行连标签删除；`[]` 保留标签填「（未找到）」（两种含义不同）。
  if (layer === 'L1' && material.callers === null) {
    dropSection(lines, '谁调用它', false);
  }

  // 数据完整性段：`degraded === null` → 连小标题一起删（不是填空串）。
  if (material.note === null) {
    dropSection(lines, '【数据完整性', true);
  }

  const filled = lines.map((line) =>
    fill(line, {
      symbol_name: ctx.name,
      symbol_kind: ctx.kind,
      file_path: ctx.relPath,
      module_role: ctx.moduleRole ?? UNKNOWN_MODULE_ROLE,
      // 契约里 `enclosingContext` 是必填 string，缺失时调用方已填 '全局'；这里
      // 只兜住空串这种形状上合法、语义上等于缺失的输入。
      enclosing_context: ctx.enclosingContext === '' ? GLOBAL_SCOPE : ctx.enclosingContext,
      signature: ctx.signature ?? NO_SIGNATURE,
      code_body: material.code ?? '',
      related_constants: material.constants ?? NO_CONSTANTS,
      callers: material.callers ?? '',
      glossary_block: material.glossary,
      completeness_note: material.note ?? '',
    }),
  );

  return filled.join('\n');
}

/** 把 `degraded.notes[]` 渲染成「【数据完整性…】」段的正文（`01` §2.6）。 */
function completenessNote(ctx: SymbolContext): string | null {
  if (ctx.degraded === null) return null;
  // notes 为空时同样整段删：留一个空标题会诱导模型编造不完整性（`01` §2.6 末段）。
  if (ctx.degraded.notes.length === 0) return null;
  return ctx.degraded.notes.join('\n');
}

/** 常量渲染：`名字 = 值` 每行一条；`[]`（查过确实没有）→ `（无）`。 */
function renderConstants(ctx: SymbolContext): string {
  if (ctx.relatedConstants.length === 0) return NO_CONSTANTS;
  return ctx.relatedConstants.map((item) => `${item.name} = ${item.value}`).join('\n');
}

/**
 * 调用方渲染：`null`（没查）→ `null`（整行删）；`[]`（查过没有）→ `（未找到）`；
 * 非空 → 名字列表，用顿号分隔。只给名字不给路径：模板写明「只有名字，没有代码」，
 * 路径会挤占本就紧张的 120 字预算，而新人靠名字就够。
 */
function renderCallers(ctx: SymbolContext): string | null {
  if (ctx.callers === null) return null;
  if (ctx.callers.length === 0) return NO_CALLERS;
  return ctx.callers.map((edge) => edge.name).join('、');
}

/** 术语块：空串/纯空白按「本次无」处理，与 `01` §2.6 的"空则填"一致。 */
function normalizeGlossary(glossaryBlock: string): string {
  return glossaryBlock.trim() === '' ? NO_GLOSSARY : glossaryBlock;
}

/**
 * 从尾部按行丢弃，直到丢掉的汉字数不少于 `needed`。返回丢掉的汉字数。
 *
 * 只丢整行：截在行中间会把一条术语或一行代码切成半句，模型读到残句比读不到更糟
 * ——它会去补全缺失的半句，那就是编造。
 */
function dropTailLines(lines: string[], needed: number): number {
  let removed = 0;
  while (lines.length > 0 && removed < needed) {
    removed += countChineseChars(lines.pop() ?? '');
  }
  return removed;
}

/**
 * 组装 prompt（契约 §4.3）。
 *
 * @param layer 层名，决定用哪套模板
 * @param ctx 已取好的符号上下文（`04` §8.2 的 19 个字段）
 * @param glossaryBlock `buildGlossaryBlock` 的结果；空串回退成 `（本次无）`
 */
export function buildExplainPrompt(
  layer: 'L0' | 'L1',
  ctx: SymbolContext,
  glossaryBlock: string,
): PromptParts {
  const material: Material = {
    code: ctx.codeBody,
    glossary: normalizeGlossary(glossaryBlock),
    constants: renderConstants(ctx),
    callers: renderCallers(ctx),
    note: completenessNote(ctx),
  };

  const render = (): string => renderUser(layer, ctx, material);

  let user = render();
  let truncated = false;

  if (countChineseChars(user) > USER_CHINESE_BUDGET) {
    truncated = true;
    const over = (): number => countChineseChars(user) - USER_CHINESE_BUDGET;

    // 第 1 步：砍 `code_body` 的尾部。代码在编辑器里本来就有，砍掉只是少一点材料；
    // 指令和输出格式砍掉就找不回来了，所以最后才考虑。
    if (material.code !== null) {
      const lines = material.code.split('\n');
      dropTailLines(lines, over());
      material.code = lines.length > 0 ? lines.join('\n') : null;
      user = render();
    }

    // 第 2 步：砍术语块。术语块的收益是"让模型敢用这些词"；砍到最后一条都没了
    // 就退回「本次无」——这本身就是合法状态（没有术语表时就是这样）。
    if (over() > 0) {
      const lines = material.glossary.split('\n');
      dropTailLines(lines, over());
      material.glossary = lines.length > 0 ? lines.join('\n') : NO_GLOSSARY;
      user = render();
    }

    // 第 3 步：砍常量段。整段砍光（`null`）比留一个空标签好——空标签会让模型
    // 以为"本来应该有常量"而去补一个（`01` §2.6 纪律 2 的原话）。
    if (over() > 0 && material.constants !== null) {
      const lines = material.constants.split('\n');
      dropTailLines(lines, over());
      material.constants = lines.length > 0 ? lines.join('\n') : null;
      user = render();
    }

    // 第 4 步：删调用方那一行。这里选"删行"而不是填「（未找到）」：明明查到了
    // 调用方却告诉模型没找到，是把假事实写进 prompt，违反 P0 第 5 条。
    if (over() > 0 && material.callers !== null) {
      material.callers = null;
      user = render();
    }

    // 第 5 步：到底了。四段可裁材料砍光后，材料只剩「符号名 / 种类 / 所在文件 /
    // 所在模块的角色 / 签名」这 5 行加固定文本，固定文本本身约 460 汉字，
    // 一定在 3300 预算内——所以这里不会再有第 6 步。
    //
    // 有意**不做按字符硬切**：切在字符中间会把【输出】段的 JSON 骨架切成半截，
    // 请求必然解析失败，比超预算几个字更糟。换句话说，兜底保证的是"必然可解析"，
    // 不是"必然 ≤3300"——正常输入到不了这里，真到了这里说明 `04` 的四档截断
    // 有 bug，超预算本身就是要暴露的信号，不该被悄悄吞掉。
  }

  return { system: buildSystem(), user, userChineseChars: countChineseChars(user), truncated };
}

/** 仅供核查用：P0 前缀的逐字文本（md5 比对与测试用，不参与运行时逻辑）。 */
export const P0_PREFIX_TEXT: string = P0_PREFIX.join('\n');

/** 仅供核查用：项目简报的逐字文本。 */
export const PROJECT_BRIEF_TEXT: string = PROJECT_BRIEF.join('\n');

/** 仅供核查用：各层模板的逐字文本（含未替换的占位符）。 */
export const TEMPLATES: Readonly<Record<'L0' | 'L1', string>> = Object.freeze({
  L0: L0_TEMPLATE.join('\n'),
  L1: L1_TEMPLATE.join('\n'),
});
