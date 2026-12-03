/**
 * hover 卡片的纯渲染层（`03` §1.4 的 `core/render.ts`，即 `hoverModel.ts` 的纯函数部分）。
 *
 * 职责只有一件事：把调用方拼好的 `HoverViewModel` 变成一组 markdown 块，供
 * `src/vscode/hover.ts` 用 `join('\n\n')` 拼成 `MarkdownString`。这里**不做 IO、不读时钟、
 * 不碰全局状态**：同样的输入必须给同样的输出，否则「超预算时先砍谁」就无法用单测固定住
 * （`03` §1.4 末尾明确要求这条砍序是纯函数测试）。
 *
 * 本文件属于 `src/core/**`，按 `m1-contracts` §0.1 **禁止** import `vscode`（连 `import type`
 * 都不行），也不引任何 Node 专有 API。命令白名单、`file://` 定义链接都只是字符串，
 * 由 `hover.ts` 负责把它们塞进 `MarkdownString` 并设置 `isTrusted`。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 行数预算的口径（`01` §5.2 / `03` §2.4）
 * ─────────────────────────────────────────────────────────────────────────
 * 预算按「渲染行」而不是字符数算：hover 宽约 500px、13px 字号时每行约 32 个汉字，
 * 设计取 **26 字/行** 的保守值（留 20% 余量，因为 `--vscode-hover-maxWidth` 与字号
 * 都是用户可改的）。`countRenderedLines` 就是这条口径的唯一实现：按 `\n` 分行后，
 * 每行取 `ceil(字符数 / 26)`。**markdown 的 `**`、`$(info)` 等标记也计入字符数**——
 * 这是刻意的保守估计，宁可少排一行，也不要让卡片贴边出现滚动条。
 *
 * 命令链接行是唯一不按字符估算的块：它的折行只看 `RenderOptions.maxWidthPx`
 * （`03` §2.4 的表里链接行固定占 1 行、窄窗口折成 2 行）。这样「链接压缩」这一步
 * 才有可观测的行数收益。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 超预算时先砍谁（`01` §5.2，从先砍到后砍，顺序不可调）
 * ─────────────────────────────────────────────────────────────────────────
 * 1. 术语脚注（从末尾开始，一次砍一条；它只是辅助，用户可去侧边栏查）
 * 2. clangd 签名行（`vm.signature`；同样的声明在语言服务自己的悬停里仍能看到）
 * 3. L1 `why` 砍到 1 行
 * 4. L1 `what` 砍到 1 行
 * 5. 命令链接压成 2 字短标签（只在压缩真能减少行数时执行）
 * 6. **L0 永不砍**——它是「扫一眼」的全部价值，砍掉就等于卡片没内容
 *
 * 真定义链接（`vm.definition`）也不砍：它是本轮「跳转定义」修复的落点，砍掉就把
 * 用户打回「按 F12 猜位置」的老路。它不参与砍序，但**按实际渲染行数计入预算**
 * （标签里的完整相对路径可能折成 2 行，固定按 1 行算会让裁剪提前收手）。
 * 砍过任何东西后，卡片底部补一行灰字入口（`01` §5.2 排版规则 4：被截断的字段
 * 末尾不补省略号，改用「更完整的说明在侧边栏」这条出口）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 三种块的身份（`03` §2.5.1 / §6）
 * ─────────────────────────────────────────────────────────────────────────
 * - `symbol`：`symbolProvider` 同步返回的那块，只陈述**恒定事实**（标题、种类与位置、
 *   定义跳转）。硬要求：**绝不能出现「正在解释」「加载中」这类时效性文字**——
 *   多 provider 的结果是累加的（`03` §2.3），这种话一旦写进去，内容到达后也删不掉。
 * - `content`：`contentProvider` 返回的解释块，带 L0 / 签名 / 真定义 / L1 / 脚注 / 命令链接。
 * - `offline`：鉴权失败、网关不可达、超时等失败路径的短块。它也要能单独读懂，
 *   所以必须自带标题、位置和一句明确提示（提示文案放在 `l0`，这是模型结构里
 *   唯一的自由文本位）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 面向用户的文案（内部 key 仍是 L0–L3）
 * ─────────────────────────────────────────────────────────────────────────
 * 用户看不到「L1 / L2 / L3」这些内部编号。面板四个分区依次叫
 * **一句话概括 / 详细解释 / 深入解释 / 相关调用**（悬停卡片只用到其中三项：
 * 一句话概括、详细解释、相关调用）。协议、缓存 key、日志里的 `L0`–`L3` 不动，
 * 只换展示文案——这样缓存与面板协议不必跟着改。
 */

/** 每渲染行可容纳的汉字数（`01` §5.2 的保守口径；`03` §2.4 取同一个值）。 */
export const CHARS_PER_LINE = 26;

/** hover 宽度低于该值时，三个命令链接折成 2 行（`01` §5.2 表格的「窄窗口下折成 2 行」）。 */
const NARROW_HOVER_PX = 400;

/** L1 两个字段的固定前缀（`01` §5.2 排版规则 1：各占一段、段间空行、不加 `###`）。 */
const WHAT_PREFIX = '**做什么**：';
const WHY_PREFIX = '**为什么**：';

/** 块内多个链接之间的分隔符（`03` §3.2 规则 2：用 ` · ` 填充，不用大空白）。 */
const LINK_SEPARATOR = ' · ';

/**
 * 一段 markdown 链接 `[文字](目标)`，文字里可能有转义的方括号（见 `escapeLabelText`）。
 * 量显示宽度时要先用它把链接还原成「读者真正看到的文字」——链接目标里编码了整条符号
 * 身份或完整 URI，几百个字符，按原文量会把「一行」永远判成几十行。
 */
const RENDERED_LINK_RE = /\[((?:\\[\\[\]]|[^\]])*)\]\([^)\n]*\)/g;

/** 真定义链接的标签（`vm.definition` 存在时才渲染这一行）。 */
const DEFINITION_LABEL = '定义';

/** 被截断后底部的灰字入口。行数固定按 1 行计（它是一条链接，不按字符折行）。 */
const TRUNCATED_NOTE = '[更完整的说明在侧边栏](command:hoverAi.openPanel)';
const TRUNCATED_NOTE_LINES = 1;

/**
 * 低置信度提示行：`SymbolContext.confidence === 'low'` 时进**符号块**。
 *
 * 为什么必须有这一行：`confidence` 由抽取层按「ERROR 子树是否落在符号行范围内」算出
 * （`core/parse/extract.ts`），但它此前只被写进 `degraded.notes`，而那条 notes 只进
 * **prompt**、不进 hover 卡片——于是最不可信的那些符号（符号范围被判错，由范围算出的
 * 调用方 / 被调用方随之张冠李戴）在界面上看起来和正常符号一模一样。本项目的一条硬原则
 * 是「错的答案比没有答案危险得多」，所以这种符号必须在读者眼前标出来，而不是只在模型
 * 的输入里悄悄记一笔。
 *
 * 措辞刻意绕开「置信度低 / confidence low」这类机器话：零基础读者不知道 confidence 是
 * 什么，但看得懂「位置可能识别错」「调用关系未必可信」——这正是 `low` 的两个具体后果
 * （符号的起止范围错了，由范围扫描出的 callers/callees 就跟着错）。只写一行（含 `> `
 * 与 emoji 共 25 个字符，在 26 字/行的口径内），且由渲染层决定放在标题与「定位到本行」
 * 之后，不打断「先看这是什么」的阅读顺序。
 *
 * `low` 的判定只集中在 `isLowConfidence` 一处：反向验证（把它临时改成恒 `false`）时
 * 所有路径一起变哑，不会出现「符号块还亮、内容块已灭」这种半截状态。
 *
 * 只导出这一个常量，四条渲染路径（`renderSymbolBlock` / `renderContentBlock` /
 * `hover-state.ts` 的 `symbolFactsMarkdown` / `contentViewModel`）共用同一句文案：
 * 改一处不会让几条路径的说法漂移。
 */
export const LOW_CONFIDENCE_NOTE = '> ⚠️ 符号位置可能识别有误，调用关系未必可信';

/**
 * 低置信度判定：唯一判定点。
 *
 * 四条渲染路径（`renderSymbolBlock` / `renderContentBlock` / `symbolFactsMarkdown` /
 * `contentViewModel` 所在的组装层）都走这一个判断，不各写一份 `=== 'low'`。这样反向
 * 验证「把它改成恒 false → 新用例全红」才是对所有路径一起生效的，不会出现「某条路径
 * 还亮着、另一条已灭」的半截状态。
 *
 * 参数收成 `'high' | 'low' | null | undefined`：符号块在抽取前返回，`confidence` 是
 * `null`/缺省；内容块的 `HoverCached.confidence` 缺省时是 `undefined`。两种「没有」都
 * 按 `high`（不提示）处理。
 */
export function isLowConfidence(confidence: 'high' | 'low' | null | undefined): boolean {
  return confidence === 'low';
}

/**
 * hover 卡片内允许的 command 链接白名单（`03` §3.3 的 6 条 + 编辑器区面板入口）。
 *
 * 只增不减地列**我们自己的**命令，具体条数由 `test/unit/render.test.ts` 与
 * `test/unit/hover-compact.test.ts` 的逐条断言锁住（那里才是「有没有多放行」的判据）。
 * 它只控制 `MarkdownString.isTrusted.enabledCommands`，与命令面板里的命令总数
 * 是两个口径，不要互相校验。`vscode.open` / `workbench.*` / `editor.*` 一律不放：
 * 模型输出里的链接虽然会被 `sanitizeModelText` 清洗，但清洗是「尽力而为」，
 * 权限闸门不能建立在上游一定干净这个假设上。
 *
 * `hoverAi.openEditorPanel`（极简卡片的「详细解释」）由另一条线注册。**它还没注册时也
 * 必须留在白名单里**：白名单是「允许被点击」的上限，不是「一定存在」的清单；命令
 * 不存在时 VS Code 只会提示命令未找到，不会执行任何危险动作。真正的优雅降级在
 * `renderHoverCompact` 里按「命令是否在白名单」决定渲染成链接还是纯文本，覆盖的是
 * 白名单被收窄（或未来拆分白名单）的情形。
 */
export const ALLOWED_COMMANDS: readonly string[] = Object.freeze([
  'hoverAi.openPanel', // 打开侧边栏并定位到这个符号
  'hoverAi.openEditorPanel', // 在编辑器区（Beside）打开讲解，带「详细解释 / 相关调用」切换（极简卡的「详细解释」）
  'hoverAi.explainDeeper', // L2：在面板里请求「深入解释」
  'hoverAi.showRelations', // L3：在面板里请求「调用关系」
  'hoverAi.askAbout', // 打开面板并把光标放到输入框
  'hoverAi.setToken',
  'hoverAi.configureConnection', // 「未配置令牌 / 鉴权失败」卡片专用
  'hoverAi.retryThis', // 超时或失败短块里的「重试」
]);

/**
 * 压缩状态下的 2 字短标签（`01` §5.2 砍序第 4 步：压成「深入」「关系」「提问」）。
 *
 * 文档点名的三个是**举例不是穷举**：白名单里每条命令都可能出现在链接行里，缺标签
 * 会让压缩态渲染出长文案、反而更占行，所以每条都给 2 字标签（`面板` / `编辑` /
 * `令牌` / `连接` / `重试` 按同一口径补的）。白名单外的命令不会走到这里，
 * `shortenLabel` 另留了取标签前两字的兜底——白名单外的命令本不该被渲染成链接，
 * 这里只是不让渲染层抛错。
 *
 * 与 `ALLOWED_COMMANDS` 必须**同增同减**：白名单加一条命令而这里漏了标签，窄窗口
 * 压缩时那条链接会按 `shortenLabel` 取标签前两字，长度不可预期、把链接行顶成多行。
 * 白名单本身的条数与内容由 `test/unit/render.test.ts` 与 `hover-compact.test.ts`
 * 逐条钉住。
 */
const SHORT_LABELS: Readonly<Record<string, string>> = Object.freeze({
  'hoverAi.openPanel': '面板',
  // 悬停卡片里的完整标签是「编辑器区」（`hover-state.ts` 的 `CONTENT_LINK_SPECS`），
  // 压缩态取「编辑」；极简卡片的「详细解释」是另一条渲染路径的固定文案，不走这张表。
  'hoverAi.openEditorPanel': '编辑',
  'hoverAi.explainDeeper': '深入',
  'hoverAi.showRelations': '关系',
  'hoverAi.askAbout': '提问',
  'hoverAi.setToken': '令牌',
  'hoverAi.configureConnection': '连接',
  'hoverAi.retryThis': '重试',
});

/**
 * 渲染层的输入模型（`03` §1.4，签名一字不改）。
 *
 * 全部字段都是可序列化数据：`hover.ts` 从 `explain()` 的结果拼出来，单测可以直接构造。
 */
export interface HoverViewModel {
  /** "ConsumeFrozenSurfaceBuffers" */
  title: string;
  /** "函数 · rs_main_thread.cpp:268" */
  subtitle: string;
  /** 一句话；`offline` 块里承载「网关鉴权失败，点击设置令牌」这类提示 */
  l0: string | null;
  /** L1 两段；没有 L1 时为 null */
  l1: { what: string; why: string } | null;
  /**
   * 定义签名（clangd / 抽取得到的声明原文，例如
   * `void ConsumeFrozenSurfaceBuffers(uint32_t& count)`）。
   *
   * 这就是读者在 clangd 自带悬停里看到的那一行：把它并进同一张卡片，读者不必
   * 再在「我们的讲解」和「语言服务的悬停」之间来回看。缺省 / 空串即不渲染。
   */
  signature?: string | null;
  /**
   * clangd 校验过的**真定义位置**。`uri` 是完整的 `file:` URI，卡片用它渲染成
   * 可点击的「定义 文件:行」跳转。
   *
   * 为什么单独一个字段而不是塞进 `links`：`links` 的每一项都会被当成命令链接
   * （需要 `command:` 前缀与参数编码），而定义是普通的 `file:` 链接，两者的渲染
   * 与降级规则不同（命令白名单不适用于外部 URL）。缺省表示「不知道定义在哪」，
   * 此时**不渲染任何定义行**——给出一个指错地方的链接比没有链接危险得多。
   */
  definition?: { path: string; line: number; uri: string } | null;
  /** 术语脚注，0–2 条 */
  footnotes: string[];
  /**
   * 本层正文用到的术语（模型点名的 id 对照术语表后的形态）。
   *
   * 与 `footnotes` 分开而不是让调用方先拼好再塞进去：数量上限、单行 26 字的裁法都在
   * 渲染层（`termFootnotes`），调用方只负责「按相关度排好序」，两处各写一份必然漂移。
   * 缺省即「没有术语可标注」，不渲染任何脚注行。
   */
  terms?: readonly { term: string; oneLine: string; analogy: string }[];
  /** 命令链接或 `file://` 定义链接；`command` 以 `scheme://` 开头时按普通链接渲染 */
  links: { label: string; command: string; args: unknown[] }[];
  /** 是否做过截断（决定底部那行灰字） */
  truncated: boolean;
  /** 本块的身份：符号块 / 内容块 / 离线提示块 */
  kind: 'symbol' | 'content' | 'offline';
  /**
   * 符号定位置信度（`SymbolContext.confidence`，见 `core/types.ts` 字段 16）。
   *
   * 可选：缺省按 `'high'` 处理（不渲染任何提示）。只有抽取层明确算出 `'low'` 时才带这个
   * 字段——符号块在抽取之前就要返回，那时根本不知道置信度，所以它必然缺省；内容块则在
   * 抽取完成后由 `contentViewModel` 从镜像里带出。判定与文案的唯一落点是
   * `LOW_CONFIDENCE_NOTE` / `isLowConfidence`，两条渲染路径共用。
   */
  confidence?: 'high' | 'low';
}

/** 渲染选项（`03` §1.4）。`maxLines` 由调用方按字号算出；`<= 0` 视为不限行。 */
export interface RenderOptions {
  maxLines: number;
  maxWidthPx: number;
}

/** 内部别名，避免把 `HoverViewModel['links'][number]` 写满每一处签名。 */
type HoverLink = HoverViewModel['links'][number];

/** 预算裁剪过程中会变的那部分内容。 */
interface TrimState {
  footnotes: string[];
  what: string | null;
  why: string | null;
  /** 签名行（clangd 给的声明原文）；超预算时排在做/为什么之后、链接之前 */
  signature: string | null;
  /** 命令链接是否已压成短标签 */
  compressed: boolean;
  /** 本次渲染是否砍过东西（与 `vm.truncated` 任一为真就补底部灰字） */
  cut: boolean;
}

/* ------------------------------------------------------------------ */
/* 1. 行数口径                                                          */
/* ------------------------------------------------------------------ */

/**
 * 按「26 字/行」估算一段 markdown 文案的渲染行数。
 *
 * - 空串 → 0 行（调用方据此跳过该块）；
 * - 按 `\n` 分行，每行 `ceil(字符数 / 26)`，最少 1 行（空行也占一行的高度）；
 * - markdown 标记计入字符数（保守口径，见文件头）。
 *
 * 示例（也是单测的边界）：25 字 = 1 行，26 字 = 1 行，27 字 = 2 行。
 */
export function countRenderedLines(text: string): number {
  if (text === '') return 0;
  let total = 0;
  for (const line of text.split('\n')) {
    total += Math.max(1, Math.ceil(line.length / CHARS_PER_LINE));
  }
  return total;
}

/**
 * 单个字符占的显示宽度（以「一个汉字 = 1 行宽」为单位）。
 *
 * 为什么需要它：`countRenderedLines` 把每个字符都按汉字满宽算（26 字/行）。这对纯中文
 * 正文是对的、且刻意保守；但**代码**（签名、标识符、`path:line`）是西文，同样 26 个
 * 字符在 500px 的悬停框里只占半行多一点。拿满宽口径去量签名，会把 `class AppendCompiler
 * : public IResourceCompiler`（47 字符）判成 2 行而丢掉——真实仓库实测 85% 的签名因此被
 * 弃，而这恰恰是用户要的「clangd 解释和卡片在一起」。
 *
 * 口径：CJK（统一表意、标点、假名、谚文、全角形式）按 1，其余（ASCII 代码、空格、标点）
 * 按 0.5。26 个汉字仍是 1 行，52 个 ASCII 也是 1 行——于是**中文正文的行数与
 * `countRenderedLines` 完全一致**（既有测试中 `'字'.repeat(26/27)` 的边界不变），
 * 只是西文不再被高估一倍。
 *
 * emoji 按 1 计（U+1F300–U+1FAFF、U+2600–U+27BF 等）：终端与编辑器里它是双宽字形，按
 * 半宽量等于把「每行 52 个 emoji」当成放得下，实际会折行。代码签名里出现 emoji 极罕见，
 * 这条只影响「用 emoji 说事」的注释性签名，保守量不会误伤真实代码。
 */
function charWidth(codePoint: number): number {
  return (
    (codePoint >= 0x1100 && codePoint <= 0x115f) || // 谚文字母
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf) || // CJK 部首 / 标点 / 假名 / 统一表意
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) || // 谚文音节
    (codePoint >= 0xf900 && codePoint <= 0xfaff) || // CJK 兼容表意
    (codePoint >= 0xfe30 && codePoint <= 0xfe4f) || // CJK 兼容形式
    (codePoint >= 0xff00 && codePoint <= 0xff60) || // 全角 ASCII
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) || // 全角符号
    (codePoint >= 0x1f300 && codePoint <= 0x1faff) || // emoji（双宽字形）
    (codePoint >= 0x2600 && codePoint <= 0x27bf) || // 杂项符号与装饰符号（⚠ ✅ 等）
    (codePoint >= 0x20000 && codePoint <= 0x3fffd) // CJK 扩展 B 及以后
  ) ? 1 : 0.5;
}

/**
 * 按**显示宽度**估算一段 markdown 的渲染行数（CJK 满宽、西文半宽，见 {@link charWidth}）。
 *
 * 只给极简卡用：它的核心契约是「显示行数 ≤ `COMPACT_MAX_LINES`」的**视觉高度**，而
 * 卡片里既有中文一句话、又有西文签名与标识符，必须用同一把尺子量两者。完整版继续用
 * `countRenderedLines`（它面对的是长篇中文正文，满宽口径正合适，且已有测试逐字钉住）。
 */
export function visualLines(text: string): number {
  if (text === '') return 0;
  let total = 0;
  for (const line of text.split('\n')) {
    let width = 0;
    for (const ch of line) width += charWidth(ch.codePointAt(0) ?? 0);
    total += Math.max(1, Math.ceil(width / CHARS_PER_LINE));
  }
  return total;
}

/* ------------------------------------------------------------------ */
/* 2. 块文案                                                            */
/* ------------------------------------------------------------------ */

/** 去掉首尾空白；空串视为「没有这段」（避免渲染出空块）。 */
function normalize(text: string | null): string | null {
  if (text === null) return null;
  const trimmed = text.trim();
  return trimmed === '' ? null : trimmed;
}

/** 标题块：符号名加粗；种类与位置由调用方拼在 `subtitle` 里。 */
function titleLine(title: string): string {
  return `**${title}**`;
}

/** L1 `what` 段（`**做什么**：…`）。 */
function whatLine(what: string): string {
  return `${WHAT_PREFIX}${what}`;
}

/** L1 `why` 段（`**为什么**：…`）。 */
function whyLine(why: string): string {
  return `${WHY_PREFIX}${why}`;
}

/**
 * clangd 的声明原文（就是语言服务自带悬停里那一行）。
 *
 * 用行内代码而不是普通正文：签名里全是 `&`、`*`、`::`，走正文会被 markdown 当成
 * 格式标记（`*` 尤其会吃掉半行）。`inlineCode` 会自动避免反引号冲突。
 */
function signatureLine(signature: string): string {
  return inlineCode(signature.trim());
}

/**
 * 真定义链接：`[定义：rs_main_thread.cpp:268](file:///…/rs_main_thread.cpp#L268)`。
 *
 * 链接目标是**宿主校验过的** `file:` URI（`probeDefinition` 的三道校验：scheme、
 * 工作区内、目标行含符号名）。这里不再做任何判断——`vm.definition` 缺省时调用方
 * 根本不会走到这个函数，不会渲染出一行指错地方的链接。
 *
 * 极简卡只写文件名、不写完整相对路径：`source/developtools/.../config_parser.cpp`
 * 这类路径在 500px 的悬停框里要折两三行，而用户此刻只关心「能点过去」；完整路径
 * 仍在链接目标里，完整版把路径写全。`basenameOf` 只按最后一个 `/` 切，不碰盘符。
 */
function definitionLine(definition: { path: string; line: number; uri: string }, short = false): string {
  const shown = short ? basenameOf(definition.path) : definition.path;
  // 路径里的 `]` / `[` 会提前结束或打乱 markdown 的链接文字部分（Linux 上 `a].cpp` 是合法
  // 文件名），转义后再进方括号。
  return `[${DEFINITION_LABEL}：${escapeLabelText(shown)}:${definition.line}](${linkTarget(definition.uri, definition.line)})`;
}

/**
 * 拼 markdown 链接目标：`<uri>#L<line>`，并把 `(` / `)` 转成 `%28` / `%29`。
 *
 * 为什么必须转义括号：markdown 链接的目标以**第一个未配对的 `)`** 结束，而
 * `Uri.toString()` 并**不会**把路径里的括号百分号编码（Linux 上 `foo(copy).cpp` 是
 * 合法文件名）。不转义时 `file:///w/src/foo(copy).cpp#L5` 会在 `(copy` 后面的 `)` 处
 * 截断，点击目标是 `file:///w/src/foo(copy`——跳转失败且读者看不出来为什么。
 * `encodeArgs` 对命令参数做同样处理，理由相同。
 */
function linkTarget(uri: string, line: number): string {
  return `${uri}#L${line}`.replace(/\(/g, '%28').replace(/\)/g, '%29');
}

/**
 * 真定义链接的**导出版**：符号块（`core/hover-state.ts` 的 `symbolFactsMarkdown`）与
 * 内容块的渲染层用同一条构造，标签文案、路径省略规则与转义只在 {@link definitionLine}
 * 里有一份。早先符号块自己手拼过一次，于是「定义路径含 `]` 时链接提前结束」这条修复
 * 只落到了内容块上。
 */
export function definitionMarkdown(
  definition: { path: string; line: number; uri: string },
  short = false,
): string {
  return definitionLine(definition, short);
}

/**
 * 链接文字（`[...]` 里那一段）的转义。
 *
 * 方括号与反斜杠是**语法**字符（`]` 会提前结束文字，`\` 会吞掉下一个字符）；`*` 与
 * `` ` `` 是**格式**字符——它们在合法文件名里都可能出现（Linux 上 `a*b.cpp`、
 * `` t`mpl `` 都是普通文件名），出现在链接文字里时会把标签渲染成斜体/代码。
 * CommonMark 允许对任意 ASCII 标点加反斜杠，渲染结果就是该字符本身。
 *
 * 下划线**刻意不转义**：CommonMark 里词内下划线不构成强调（`a_b.cpp`、`rs_main_thread.cpp`
 * 渲染出来就是原样），而 C/C++ 文件名里下划线极其常见——统一转义只会让**所有**定义链接
 * 的原文都变成 `rs\_main\_thread.cpp`，原始字符串的可读性与断言成本都白白增加。
 */
function escapeLabelText(text: string): string {
  return text.replace(/[\\[\]*`]/g, (ch) => `\\${ch}`);
}

/** 取路径最后一段（`a/b/c.cpp` → `c.cpp`）；没有分隔符时原样返回。 */
function basenameOf(path: string): string {
  const cut = path.lastIndexOf('/');
  return cut < 0 ? path : path.slice(cut + 1);
}

/**
 * 术语脚注行。
 *
 * `01` §3.5 给的形态是「单行 `术语：…` + 灰色 `$(info)` 图标」；具体能否控色未验证，
 * 所以这里只放图标 + 文本，不尝试控制字号颜色，靠「术语：」前缀区分。调用方必须
 * 给 `MarkdownString.supportThemeIcons = true`，否则 `$(info)` 会按字面显示。
 */
function footnoteLine(footnote: string): string {
  return `$(info) ${footnote}`;
}


/**
 * 术语脚注的渲染形态（`01` §3.5 / §3.2 第 5 步的「形态 A 最多 1 条、形态 B 最多 2 条」）。
 *
 * 为什么做成纯函数放在渲染层：调用方（`hover-state.ts`）只需要决定「这一层的正文用到了
 * 哪几个术语」，而「一行最多几个字、前缀怎么写、多出来的怎么丢」是排版决定，属于渲染层。
 * 两边各写一份字数上限必然漂移，所以口径只在这里。
 *
 * 参数 `oneLine` / `analogy` 取自 `GlossaryEntry`；调用方传入时就已按 `terms` 的顺序排好
 * （模型最先提到的最相关），本函数**只截数量、不重排**：重排会让同一份内容在不同预算下
 * 出现不同的术语，用户第二次悬停看到的脚注会变。
 *
 * 上限 2 条是 `01` §3.2 的硬性要求；`maxCount` 允许调用方按形态再收窄（形态 A 传 1）。
 */
export function termFootnotes(
  terms: readonly { term: string; oneLine: string; analogy: string }[],
  maxCount = 2,
): string[] {
  const out: string[] = [];
  const limit = Math.max(0, Math.min(2, Math.floor(maxCount)));
  for (const t of terms) {
    if (out.length >= limit) break;
    const term = t.term.trim();
    if (term === '') continue;
    // 优先「术语：一句话解释」。解释缺失时退化成「术语：日常类比」——类比是给零基础读者
    // 的第二选择，总比只抛一个缩写强。
    const body = t.oneLine.trim() !== '' ? t.oneLine.trim() : t.analogy.trim();
    if (body === '') continue;
    const line = `${term}：${body}`;
    // 单条脚注硬上限：一行 26 字（`countRenderedLines` 的口径）。超了就整条丢弃而不是
    // 截断——截断的术语解释会变成半句话，比没有更让人困惑。
    if (line.length > CHARS_PER_LINE) continue;
    out.push(line);
  }
  return out;
}

/** 把字段压到恰好 1 行能放下的长度（不补省略号，`01` §5.2 排版规则 4）。 */
function clipToSingleLine(prefix: string, text: string): string {
  const room = CHARS_PER_LINE - prefix.length;
  if (room <= 0) return '';
  // 按**码点**截而不是 `slice`（UTF-16 code unit）：emoji 等辅助平面字符占两个 code
  // unit，`slice` 会在它们中间切开，留下半个代理对，悬停里渲染成 `�` 或方框。BMP
  // 字符（中文、ASCII）的码点数与 code unit 数相同，所以对既有内容是逐字节等价的。
  //
  // 这里刻意按**满宽**（26 字/行）截，因为调用方用 `countRenderedLines` 复核行数——
  // 两者必须是同一把尺子，否则「截一次仍判 2 行」会让裁剪循环空转。极简卡用显示宽度
  // 量行，对应的是 {@link clipToVisualLine}。
  return [...text].slice(0, room).join('');
}

/**
 * 极简卡专用：按**显示宽度**把文案夹到 1 行（与 {@link visualLines} 同一把尺子）。
 *
 * 为什么不能复用 {@link clipToSingleLine}：极简卡用 `visualLines` 量行（CJK 满宽、西文
 * 半宽），而 `clipToSingleLine` 按码点数截。一句 54 个 ASCII 字符的话显示宽度是 27 单位
 * （2 行），按码点截只剩前 26 个字符——读者丢掉近一半的句子；按显示宽度截能留下一整行
 * 52 个字符。上限仍然是 1 行，只是不再把西文当满宽浪费预算。
 */
function clipToVisualLine(text: string): string {
  let width = 0;
  let out = '';
  for (const ch of text) {
    const w = charWidth(ch.codePointAt(0) ?? 0);
    if (width + w > CHARS_PER_LINE) break;
    width += w;
    out += ch;
  }
  return out;
}

/** 判断链接目标是不是普通 URL（`file:///...#L268`、`https://...`）。 */
function isExternalUrl(target: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(target);
}

/**
 * 编码命令参数。
 *
 * VS Code 的 `command:` 链接格式是 `command:<命令名>?<JSON 数组>`，参数必须是
 * URI 编码后的 JSON。`encodeURIComponent` 不会转义 `(` 与 `)`，而 markdown 链接的
 * 目标以 `)` 结束——参数里一旦带括号，整条链接会被提前截断。所以额外把这两个字符
 * 转成 `%28` / `%29`，`decodeURIComponent` 仍能还原（单测覆盖）。
 *
 * `args` 为空时返回 null，调用方据此写成不带 `?` 的形式。
 */
function encodeArgs(args: readonly unknown[]): string | null {
  if (args.length === 0) return null;
  return encodeURIComponent(JSON.stringify(args))
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29');
}

/** 渲染一条链接：普通 URL 原样输出，命令链接拼 `command:` 前缀与可选参数。 */
function renderLink(link: HoverLink, label: string = link.label): string {
  if (isExternalUrl(link.command)) return `[${label}](${link.command})`;
  const encoded = encodeArgs(link.args);
  const target =
    encoded === null ? `command:${link.command}` : `command:${link.command}?${encoded}`;
  return `[${label}](${target})`;
}

/** 压缩状态下的 2 字标签；白名单外的命令取标签前两字。 */
function shortenLabel(link: HoverLink): string {
  const mapped = SHORT_LABELS[link.command];
  if (mapped !== undefined) return mapped;
  return Array.from(link.label).slice(0, 2).join('');
}

/** 链接行是否折行（只看宽度，见文件头）。 */
function wrapsLinkLine(linkCount: number, compressed: boolean, widthPx: number): boolean {
  return !compressed && widthPx < NARROW_HOVER_PX && linkCount >= 3;
}

/** 链接行的行数：0 条链接 0 行，否则 1 行，窄窗口下三个链接折成 2 行。 */
function linkLineCount(linkCount: number, compressed: boolean, widthPx: number): number {
  if (linkCount === 0) return 0;
  return wrapsLinkLine(linkCount, compressed, widthPx) ? 2 : 1;
}

/** 拼链接行；折行时前两条一行、其余一行（块内只允许单个 `\n`，见任务约束 6）。 */
function linkLine(links: readonly HoverLink[], compressed: boolean, widthPx: number): string {
  const rendered = links.map((link) =>
    compressed ? renderLink(link, shortenLabel(link)) : renderLink(link),
  );
  if (!wrapsLinkLine(links.length, compressed, widthPx)) {
    return rendered.join(LINK_SEPARATOR);
  }
  const first = rendered.slice(0, 2).join(LINK_SEPARATOR);
  const rest = rendered.slice(2).join(LINK_SEPARATOR);
  return `${first}\n${rest}`;
}

/* ------------------------------------------------------------------ */
/* 3. 三种块                                                            */
/* ------------------------------------------------------------------ */

/**
 * 符号块：标题 + 副标题 + 定义链接。
 *
 * 只保留 `file://` / `https://` 这类普通链接——命令链接即使被误传进来也不渲染，
 * 否则「第一块只陈述恒定事实」这条会被 `hoverAi.*` 链接破坏。刻意不渲染 `l0`：
 * 这一块在内容到达前就要出现，任何解释性文字都属于「时效性内容」。
 *
 * `l0` / `l1` / `footnotes` 在这里被**静默忽略**（经裁定，保持丢弃、不报错）：
 * `HoverViewModel` 是三种块共用的结构，调用方按 `kind` 分派填字段是正常写法，
 * 对 `symbol` 块多填一个 `l0` 属于冗余而非错误。为这种无害情形抛错，会把
 * 「多填一个字段」升级成宿主崩溃。
 */
function renderSymbolBlock(vm: HoverViewModel): string[] {
  const blocks = [titleLine(vm.title), vm.subtitle];
  const definitionLinks = vm.links.filter((link) => isExternalUrl(link.command));
  if (definitionLinks.length > 0) {
    blocks.push(definitionLinks.map((link) => renderLink(link)).join(LINK_SEPARATOR));
  }
  // 低置信度提示放在**标题、副标题、定位链接都说完之后**：读者先确认「这是什么东西、
  // 在哪个文件的哪一行」，再读到「这行的位置本身可能识别错了」。提前放会打断阅读顺序，
  // 也会让正常的符号块显得像警告。`high` / 缺省时一个字符都不加（既有测试逐字断言卡片）。
  if (isLowConfidence(vm.confidence)) blocks.push(LOW_CONFIDENCE_NOTE);
  return blocks;
}

/**
 * 离线块在 `l0` 缺失时的兜底提示。
 *
 * `03` §6 的原则是「任何一条失败都不能让 hover 变成空白」，所以即使调用方漏填提示，
 * 这一块也必须能单独读懂。文案刻意保持中性：具体是鉴权失败还是超时由调用方决定，
 * 这里只说明「暂时没内容」。
 */
const OFFLINE_FALLBACK_HINT = 'AI 解释暂不可用，可稍后重试';

/**
 * 离线块：标题 + 副标题 + 一句明确提示 + 对应链接。
 *
 * 提示文案取 `l0`（`03` §6.1/§6.2 的三条失败路径都由调用方写在这一位），
 * 缺省时用 `OFFLINE_FALLBACK_HINT` 兜底。
 *
 * **本块不参与 `maxLines` 裁剪**（经裁定，这是硬要求，不是省略）：`03` §6.1 / §6.2
 * 要求离线与超时短块必须**自包含**——用户落在这个状态时，唯一的出路就是点「重试」
 * 或去「设置令牌」。按行数砍掉提示或链接，等于让一次已经发生的失败变成用户无路可走
 * 的失败（`03` §3.4 给 `retryThis` 进命令面板的是同一个理由）。所以宁可让这块超出
 * 预算，也不让它缺一块。
 *
 * 仍渲染 `vm.terms`：离线/额度块在命中缓存时展示的就是那份缓存内容，它的术语脚注
 * 与内容同源，丢掉会让「有缓存 vs 没缓存」的差别看起来比实际更大。放在提示与链接
 * 之前，与内容块的相对位置一致。
 *
 * 同样渲染 `confidence`：命中缓存时卡片展示的就是缓存内容，抽取层判定「符号位置可能
 * 识别有误」这件事不因网关离线而消失。本块不参与裁剪，多这一行是安全的。
 */
function renderOfflineBlock(vm: HoverViewModel): string[] {
  const blocks = [titleLine(vm.title), vm.subtitle];
  // 与内容块同一阅读顺序：先确认「这是什么、在哪一行」，紧接着「这行的位置可能不准」，
  // 再看正文。`high` / 缺省时不加任何字符。
  if (isLowConfidence(vm.confidence)) blocks.push(LOW_CONFIDENCE_NOTE);
  blocks.push(normalize(vm.l0) ?? OFFLINE_FALLBACK_HINT);
  // 真定义来自 clangd、与网关是否可用无关。缓存里带着它时就渲染出来——离线恰恰是
  // 用户最需要「至少能跳到实现看一眼」的时候，把它藏在缓存里等于白存。
  if (vm.definition !== null && vm.definition !== undefined) blocks.push(definitionLine(vm.definition));
  for (const footnote of termFootnotes(vm.terms ?? [])) blocks.push(footnoteLine(footnote));
  if (vm.links.length > 0) {
    blocks.push(vm.links.map((link) => renderLink(link)).join(LINK_SEPARATOR));
  }
  return blocks;
}

/**
 * 内容块：标题 + 副标题 + L0 + 签名 + 真定义 + L1（若有）+ 脚注 + 链接行 +
 * （截断时）灰字入口。
 *
 * 「一张卡片」的落点：clangd 能给的两项事实（声明原文、真定义位置）与 AI 的两段讲解
 * 同框渲染，读者不必在「我们的悬停」和「语言服务的悬停」之间来回看。
 *
 * 预算裁剪见文件头；`maxLines <= 0` 按不限行处理（`hoverAi.hoverMaxLines` 默认 0 =
 * 由调用方按字号算出，走到这里时应当已经是正数，这里的兜底只是不让 0 变成「全砍」）。
 */
function renderContentBlock(vm: HoverViewModel, opt: RenderOptions): string[] {
  const l0 = normalize(vm.l0);
  const definition = vm.definition ?? null;
  const state: TrimState = {
    // 术语脚注与状态脚注同属「正文之外的补充行」，放进同一份清单一起参与预算裁剪：
    // 行数不够时先丢它们、正文（L0 / 做什么 / 为什么）不牺牲。`termFootnotes` 已经
    // 做完条数与单行字数的裁剪，这里只把它们排到正文之后、链接行之前。
    footnotes: [
      ...vm.footnotes.map((f) => f.trim()).filter((f) => f !== ''),
      ...termFootnotes(vm.terms ?? []),
    ],
    what: normalize(vm.l1?.what ?? null),
    why: normalize(vm.l1?.why ?? null),
    signature: normalize(vm.signature ?? null),
    compressed: false,
    cut: false,
  };

  /** 是否在底部补灰字：入参声明过截断，或本次渲染确实砍了东西。 */
  const showNote = (): boolean => vm.truncated || state.cut;

  /** 当前状态下整块会占多少渲染行（含标题与副标题，`01` §5.2 的表格把它们算在内）。 */
  const measure = (): number => {
    let total = countRenderedLines(titleLine(vm.title)) + countRenderedLines(vm.subtitle);
    // 低置信度提示计入行数：它排在固定砍序之外（不可砍），但预算仍要如实反映它，
    // 否则「超预算先砍脚注」会在提示行存在时少砍一条、渲染结果真的超出 maxLines。
    if (isLowConfidence(vm.confidence)) total += countRenderedLines(LOW_CONFIDENCE_NOTE);
    if (l0 !== null) total += countRenderedLines(l0);
    if (state.signature !== null) total += countRenderedLines(signatureLine(state.signature));
    // 真定义不参与「砍谁」，但预算仍要如实反映它：完整版角落标签写的是完整相对路径
    // （`source/developtools/.../config_parser.cpp`），26 字/行口径下可能折成 2 行。
    // 固定按 1 行计会让裁剪提前收手，渲染结果真的超出 `maxLines`。
    if (definition !== null) total += countRenderedLines(definitionLine(definition));
    if (state.what !== null) total += countRenderedLines(whatLine(state.what));
    if (state.why !== null) total += countRenderedLines(whyLine(state.why));
    for (const footnote of state.footnotes) {
      total += countRenderedLines(footnoteLine(footnote));
    }
    total += linkLineCount(vm.links.length, state.compressed, opt.maxWidthPx);
    if (showNote()) total += TRUNCATED_NOTE_LINES;
    return total;
  };

  const budget = opt.maxLines > 0 ? opt.maxLines : Number.POSITIVE_INFINITY;

  // 固定砍序（文件头第 1–5 条）。每一步只做一次、做完重新量；L0 与真定义不在任何
  // 分支里，它们只在最后按原样渲染，这是「L0 永不砍」在代码层面的唯一实现点。
  for (;;) {
    if (measure() <= budget) break;

    if (state.footnotes.length > 0) {
      state.footnotes.pop();
      state.cut = true;
      continue;
    }

    // 签名行是「锦上添花」：同样的声明在 clangd 自己的悬停里仍能看到，砍它不丢事实。
    if (state.signature !== null) {
      state.signature = null;
      state.cut = true;
      continue;
    }

    if (state.why !== null && countRenderedLines(whyLine(state.why)) > 1) {
      state.why = clipToSingleLine(WHY_PREFIX, state.why);
      state.cut = true;
      continue;
    }

    if (state.what !== null && countRenderedLines(whatLine(state.what)) > 1) {
      state.what = clipToSingleLine(WHAT_PREFIX, state.what);
      state.cut = true;
      continue;
    }

    // 压缩只在「链接行本来会折成 2 行」时才有意义；否则压缩不减少行数，直接收手。
    if (!state.compressed && linkLineCount(vm.links.length, true, opt.maxWidthPx) < linkLineCount(vm.links.length, false, opt.maxWidthPx)) {
      state.compressed = true;
      state.cut = true;
      continue;
    }

    // 剩下的都不可砍（标题、L0、真定义、链接本身、灰字入口）。宁可超高也不要删内容。
    break;
  }

  const blocks = [titleLine(vm.title), vm.subtitle];
  // 低置信度提示紧跟副标题：内容块没有「定位到本行」那一行（那是符号块的事），
  // 所以读者确认「这是什么、在哪一行」之后紧接着看到「这行的位置可能不准确」，
  // 与符号块里的同一句提示保持同样的阅读顺序。`high` / 缺省时不加任何字符。
  if (isLowConfidence(vm.confidence)) blocks.push(LOW_CONFIDENCE_NOTE);
  if (l0 !== null) blocks.push(l0);
  // 签名与真定义紧跟一句话：读者先知道「这是什么」（一句话），再看到「语言服务
  // 认定的声明与定义在哪」，最后才是 AI 的详细解释——与 clangd 原生悬停的阅读顺序一致。
  if (state.signature !== null) blocks.push(signatureLine(state.signature));
  if (definition !== null) blocks.push(definitionLine(definition));
  if (state.what !== null) blocks.push(whatLine(state.what));
  if (state.why !== null) blocks.push(whyLine(state.why));
  for (const footnote of state.footnotes) blocks.push(footnoteLine(footnote));
  if (vm.links.length > 0) {
    blocks.push(linkLine(vm.links, state.compressed, opt.maxWidthPx));
  }
  if (showNote()) blocks.push(TRUNCATED_NOTE);
  return blocks;
}

/**
 * 渲染入口（`03` §1.4，签名一字不改）。
 *
 * 每个数组元素是一个 markdown 块，调用方用 `join('\n\n')` 拼——本函数内部**不**拼
 * `\n\n` 再 split，块内换行只用单个 `\n`（链接折行）。
 */
export function renderHoverModel(vm: HoverViewModel, opt: RenderOptions): string[] {
  if (vm.kind === 'symbol') return renderSymbolBlock(vm);
  if (vm.kind === 'offline') return renderOfflineBlock(vm);
  return renderContentBlock(vm, opt);
}

/* ------------------------------------------------------------------ */
/* 3b. 极简悬停（默认形态）                                             */
/* ------------------------------------------------------------------ */

/**
 * 极简卡片的**渲染行数**硬上限（按 `visualLines` 的显示宽度算，不是数组元素数）。
 *
 * 为什么是 5：`01` §5.2 的「形态 A（第 1 次悬停，只有 L0）」把安全高度写成 ≤5 行——
 * 标题 1 + 一句话 ≤2 + 脚注 0–1 + 入口 1。本卡把「脚注」那一行换成了 clangd 的声明原文
 * （用户明确要求「clangd 的解释和卡片在一起」），于是 5 行的构成是：
 * 1. 标题行 `` `符号名` · 种类 ``（长标识符可能折 2 行）；
 * 2. 一句话概括（L0，40 汉字上限，真实中文一般折 2 行）；
 * 3. clangd 的声明原文（`vm.signature`，视觉上放得下多宽就放多宽，见 `visualLines`）；
 * 4. 底部一行：真定义链接 +「详细解释」+「相关调用」。
 *
 * 早先取 4 且按「数组元素数」判，结果真实数据里 100% 的卡片实际渲染 5–6 行（标题与
 * 一句话各折 2 行），4 行上限形同虚设；而签名又按汉字宽度判、85% 被误丢。现在按显示
 * 行数把关：一句话可以占 2 行（它是核心），签名只有省得出 1 行时才进——放不下时先丢它，
 * 因为同样内容在 clangd 自己的悬停里仍能看到。
 *
 * **一句话与真定义永不整行删除**：前者是「扫一眼」的全部价值，后者是「跳转定义」的落点。
 * 一句话实在放不下时夹到 1 行（`clipToVisualLine`，按显示宽度截、不补省略号，符合
 * §5.2 规则 4）；「相关调用」在正文仍超时可以被让掉（它是三级出口之一，不是入口本身）。
 */
export const COMPACT_MAX_LINES = 5;

/** 「详细解释」打开编辑器区分级视图；不在白名单时退到侧栏面板。 */
const COMPACT_EXPLAIN_COMMAND = 'hoverAi.openEditorPanel';
const COMPACT_EXPLAIN_FALLBACK = 'hoverAi.openPanel';
const COMPACT_EXPLAIN_LABEL = '详细解释';

/** 「相关调用」＝面板里的调用关系（L3）。 */
const COMPACT_RELATIONS_COMMAND = 'hoverAi.showRelations';
const COMPACT_RELATIONS_LABEL = '相关调用';

/**
 * 极简卡 footer 至少保留的段数（两条命令入口：详细解释 + 相关调用）。
 *
 * 为什么是具名常量：`while (!fits() && footerParts.length > N) pop()` 里的 `N` 决定
 * 「超预算时还留几条出口」，它和上面的逐段让步顺序一起构成 `COMPACT_MAX_LINES` 的契约。
 * 写成裸 `2` 时，改 footer 段数（新增一条入口）的人不会注意到这里也要跟着动。
 */
const COMPACT_FOOTER_MIN_PARTS = 2;

/** 副标题里种类与位置的分隔符（与 `core/hover-state.ts` 的 `symbolSubtitle` 同源）。 */
const SUBTITLE_SEPARATOR = ' · ';

/** `path:line` 的形态：最后一个冒号后全是数字（路径里允许有冒号，如 Windows 盘符）。 */
const DEFINITION_RE = /:(\d+)$/;

/**
 * 极简卡片的渲染选项。
 *
 * `allowedCommands` 缺省为 `ALLOWED_COMMANDS`：生产路径由 `hover.ts` 传入同一份白名单
 * （它同时喂给 `isTrusted.enabledCommands`），单测可以传一个收窄的集合来验证降级。
 */
export interface CompactRenderOptions {
  allowedCommands?: readonly string[];
}

/**
 * 从副标题里拆出「种类」。
 *
 * 种类**本来就在**副标题里——`symbolSubtitle` 统一拼成 `函数 · a.cpp:268`（没有种类
 * 时是 `a.cpp:268`）。这里只取种类：副标题里的位置是**符号被引用的那一行**，不是定义
 * 所在行；把它标成「定义」正是旧卡片误导人的地方。真定义只认 `vm.definition`。
 *
 * `subtitle` 是代码构造的（不是模型输出），所以这里不需要走 `sanitizeModelText`。
 */
function splitSubtitle(subtitle: string): { kind: string | null } {
  const last = subtitle.lastIndexOf(SUBTITLE_SEPARATOR);
  if (last < 0) {
    // 没有分隔符：整段要么是位置（`a.cpp:268`），要么是种类；能匹配 `path:line`
    // 的一律当位置，不当作种类。
    const whole = subtitle.trim();
    return { kind: DEFINITION_RE.test(whole) || whole === '' ? null : whole };
  }
  const head = subtitle.slice(0, last).trim();
  return { kind: head === '' ? null : head };
}

/** 极简形态的标题行：`code` 格式的符号名 + 类型/种类（不重复文件名与行号）。 */
function compactTitleLine(vm: HoverViewModel, kind: string | null): string {
  // 用行内代码（反引号）而不是 `**粗体**`：悬停里代码色带底色，标识符一眼可辨，
  // 与符号块第三行 `**AI 解释** · \`name\`` 里符号名的写法一致；粗体在灰底悬停框里
  // 和普通正文的区分度不够。`inlineCode` 是渲染层已有的函数（反引号串长自动兜底），
  // 这里复用它而不是手写一对反引号，避免符号名里本来就有反引号时把标记弄断。
  //
  // 取不到种类时写「符号」而不是留空：第一行的格式是「符号名 + 种类」，空着会让
  // 读者以为后面还有内容没加载出来。
  return `${inlineCode(vm.title)} · ${kind ?? '符号'}`;
}

/**
 * 极简形态里的一个命令入口：白名单内的命令渲染成链接，否则退化成纯文本标签。
 *
 * 降级后用户仍能看到「这里可以往下看」这件事，只是点不动——比整行消失好。
 * `args` 复用 `vm.links` 里同命令那条链接的身份参数；找不到时退到 `openPanel` 的
 * 那份（同一份符号身份），再没有就不带参数（命令回到读光标的老路）。
 */
function compactCommand(
  command: string,
  label: string,
  vm: HoverViewModel,
  allowed: ReadonlySet<string>,
): string {
  if (!allowed.has(command)) return label;
  const args = vm.links.find((link) => link.command === command)?.args
    ?? vm.links.find((link) => link.command === COMPACT_EXPLAIN_FALLBACK)?.args
    ?? [];
  const encoded = encodeArgs(args);
  const target = encoded === null ? `command:${command}` : `command:${command}?${encoded}`;
  return `[${label}](${target})`;
}

/**
 * 极简悬停卡片（默认形态）。
 *
 * 与 `renderHoverModel` 的关系：**并列的两个入口，不是同一函数的开关**。完整版被
 * `test/unit/render.test.ts` 逐字节钉住，任何改动都必须让老用例显式变红；极简版是
 * 默认形态，它有自己的一套契约（`COMPACT_MAX_LINES` 显示行数上限、缺字段不占位、命令
 * 不在白名单时退化成纯文本）。把两者做成一个带 `compact` 标志的函数，会让完整版的
 * 每个分支都多一层「极简时怎么走」的判断，而完整版恰恰是最不能有行为漂移的那一个。
 *
 * 行序（见 `COMPACT_MAX_LINES` 的注释）：
 * 1. 标题行；
 * 2. 一句话（为空则整行跳过，**不占位**）；
 * 3. clangd 签名（单行放得下才渲染）；
 * 4. 底部一行：真定义链接 +「详细解释」+「相关调用」。
 *
 * 链接参数：**复用 `vm.links` 里对应命令的身份参数**，不重新构造。`contentLinks`
 * 已经把「生成这张卡片时」的符号身份（文档 URI / 名称 / 行号）编好了，极简卡的两个
 * 入口需要的是同一份身份。让命令在点击时再读光标是不行的——用户悬停后可能已经移开
 * （与 `contentLinks` 的注释同一理由）。参数只来自代码构造的 `ref`，不含用户可编辑
 * 文本，因此不违反「链接目标不得放用户输入」这条约束。
 */
export function renderHoverCompact(
  vm: HoverViewModel,
  opt: CompactRenderOptions = {},
): string[] {
  const allowed = new Set(opt.allowedCommands ?? ALLOWED_COMMANDS);

  // 极简形态只服务于「有内容可看」的内容块。符号块本来就是三行恒定事实，保持原样；
  // 离线 / 额度块必须自包含（`03` §6.1 的硬要求），砍到 5 行会把唯一的出路丢掉。
  if (vm.kind !== 'content') return renderHoverModel(vm, { maxLines: 0, maxWidthPx: 500 });

  const { kind } = splitSubtitle(vm.subtitle);

  // **L0 必须先压成单行**：`vm.l0` 来自模型输出，`sanitizeModelText` 只删 Markdown
  // 标记、不折叠换行（`sanitizeField` 只 `trim()`）。模型偶尔会把一句话写成两行，
  // 若原样拼进去，数组长度不变、渲染出来却多一行。压掉换行是第一步；后面还会
  // 按**显示行数**把它夹到 1 行（`visualLines`），那才真正守住上限。
  const l0 = normalize(vm.l0);
  const l0Text = l0 === null ? null : l0.replace(/\s*\n\s*/g, ' ');

  /** 按读者看到的文字量宽度：链接只算方括号里的标签，命令目标不占视觉宽度。 */
  const shownLines = (text: string): number => visualLines(text.replace(RENDERED_LINK_RE, '$1'));

  // 签名只在**显示上**单行放得下时才进极简卡。判定必须用 `visualLines` 而不是
  // `countRenderedLines`：后者把 26 个 ASCII 字符也当成一整行，真实仓库里 85% 的签名
  // （`class X : public Y` 这类 40–50 字符的声明）会被误判为两行而丢弃。签名是用户
  // 明确要求并进卡片的 clangd 事实，不能因为尺子不对就成批扔掉。
  const signature = normalize(vm.signature ?? null);
  const signatureRendered = signature === null ? null : signatureLine(signature);
  const signatureFits = (): boolean =>
    signatureRendered !== null && visualLines(signatureRendered) === 1;

  // 底部一行：真定义（clangd 校验过的位置，可点击跳到实现处）+ 两个分级入口。
  //
  // **不能按「固定 1 行」计**：悬停里 markdown 链接只显示方括号里的文字，命令目标再长
  // 也不占宽度；但三段标签本身就有宽度。真实仓库（78 个 C/C++ 文件）上量过：带真定义
  // 的 footer 显示成「定义：i_resource_compiler.h:128 · 详细解释 · 相关调用」，42 个半宽
  // 单位，超过 26 的半宽行宽会折成 2 行，24/78 的卡片会这样。按 1 行算就会在「正文 4 行
  // + footer 2 行」时放出 6 行的卡——上限形同虚设。所以 footer 的行数按**标签宽度**实算。
  const footerParts: string[] = [];
  if (vm.definition !== null && vm.definition !== undefined) footerParts.push(definitionLine(vm.definition, true));
  footerParts.push(compactCommand(COMPACT_EXPLAIN_COMMAND, COMPACT_EXPLAIN_LABEL, vm, allowed));
  footerParts.push(compactCommand(COMPACT_RELATIONS_COMMAND, COMPACT_RELATIONS_LABEL, vm, allowed));
  const renderFooter = (): string => footerParts.join(LINK_SEPARATOR);
  /** footer 的显示文本：链接换成方括号里的文字（命令目标不占视觉宽度）。 */
  const footerShown = (): string =>
    footerParts.join(LINK_SEPARATOR).replace(RENDERED_LINK_RE, '$1');
  const footerLines = (): number => visualLines(footerShown());

  // 正文的行数（警告 + 标题 + 一句话 + 签名）。footer 按**标签宽度**实算，见上面的注释。
  const bodyLines = (l0Line: string | null, signatureAfterClip: string | null): number =>
    (isLowConfidence(vm.confidence) ? visualLines(LOW_CONFIDENCE_NOTE) : 0)
    + visualLines(compactTitleLine(vm, kind))
    + (l0Line === null ? 0 : shownLines(l0Line))
    + (signatureAfterClip === null ? 0 : visualLines(signatureAfterClip));

  // 裁剪目标：标题 + 一句话 + 签名 + footer ≤ `COMPACT_MAX_LINES`（5）。按**显示行数**
  // 判，而不是数组长度——早先按 `lines.length > 4` 判，而最多只有 4 个元素，两个分支
  // 永远不触发；真实数据上「标题 2 行 + 一句话 2 行 + 签名 1 行 + footer 1 行」渲染成
  // 6 行，上限形同虚设。
  //
  // 让步顺序（先让到后让），每一步都重新量：
  // 1. 丢签名（同样的声明在 clangd 自己的悬停里仍能看到，是锦上添花）；
  // 2. 一句话从 ≤2 行夹到 1 行（保留前半句；仍不删整行）；
  // 3. 丢掉「相关调用」（footer 从 3 段降到 2 段，真定义与「详细解释」保留）。
  // **一句话与真定义永不整行删除**：前者是「扫一眼」的全部价值，后者是「跳转定义」的落点。
  //
  // footer 的保留下限是 `COMPACT_FOOTER_MIN_PARTS`（两条分级入口）：footer 顺序是
  // 「定义 · 详细解释 · 相关调用」，从尾部 pop 先丢「相关调用」，到两条就收手。
  // 两段仍放不下（标签本身超过两行）就接受超一行，不再删真定义或命令入口。
  let signatureText = signatureFits() ? signatureRendered : null;
  let l0Line = l0Text;
  const fits = (): boolean => bodyLines(l0Line, signatureText) + footerLines() <= COMPACT_MAX_LINES;

  if (!fits()) signatureText = null;
  if (!fits() && l0Line !== null && visualLines(l0Line) > 1) l0Line = clipToVisualLine(l0Line);
  while (!fits() && footerParts.length > COMPACT_FOOTER_MIN_PARTS) footerParts.pop();

  const lines: string[] = [compactTitleLine(vm, kind)];
  // 低置信度警告紧跟标题：`hoverCompact` 时符号块让位（`hover.ts`），这条警告没有别的
  // 路径能到达读者；而它正是「符号范围可能判错」的唯一提示，不能因为换了渲染形态就消失。
  // 完整版把它放在副标题之后、L0 之前；极简卡没有副标题，就放在标题之后，阅读顺序一致。
  if (isLowConfidence(vm.confidence)) lines.push(LOW_CONFIDENCE_NOTE);
  if (l0Line !== null) lines.push(l0Line);
  if (signatureText !== null) lines.push(signatureText);
  lines.push(renderFooter());
  return lines;
}

/* ------------------------------------------------------------------ */
/* 4. 模型输出的清洗                                                    */
/* ------------------------------------------------------------------ */

/** 图片语法 `![alt](url)`：先于链接处理，否则 `!` 会被漏在外面。 */
const IMAGE_RE = /!\[([^\]\n]*)\]\([^)\n]*\)/g;
/** markdown 链接 `[文字](目标)`。目标里不允许换行，遇到第一个 `)` 结束（与 CommonMark 一致）。 */
const LINK_RE = /\[([^\]\n]*)\]\(([^)\n]*)\)/g;
/** HTML 标签 `<tag ...>` / `</tag>`。 */
const HTML_TAG_RE = /<\/?[a-zA-Z][^<>\n]*>/g;
/** `#` 标题行：`#` 后必须有空白或行尾，避免把 `#define FOO` 当成标题。 */
const HEADING_RE = /^[ \t]*#{1,6}(?:[ \t]+|$)/;
/** 代码围栏行（``` 或 ```cpp 这类带 info string 的）。 */
const FENCE_RE = /^[ \t]*```/;
/** 表格分隔行：至少两段 `---` 且中间有 `|`（`|---|---|`、`| :--- | ---: |`）。 */
const TABLE_SEP_RE = /^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t]*$/;

/** 把一行代码包成行内代码，反引号串比内容里最长的一串多一个。 */
function inlineCode(line: string): string {
  let longest = 0;
  for (const match of line.matchAll(/`+/g)) {
    longest = Math.max(longest, (match[0] ?? '').length);
  }
  const fence = '`'.repeat(longest + 1);
  const pad = line.startsWith('`') || line.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${line}${pad}${fence}`;
}

/**
 * 把模型输出清洗成可安全塞进 hover 的纯文本（`03` §3.3 的清洗规则表）。
 *
 * **调用方是 hover 组装层（`hover-state.ts`），不是 `renderHoverModel`。**
 * `renderHoverModel` 的签名只有 `(vm, opt)`、拿不到 `allowedCommands`，所以它
 * **不做任何清洗**，`l0` / `l1.what` / `l1.why` / `footnotes` 会被原样渲染。
 * 因此组装层必须在**填这四个字段之前**先调本函数（一次一处，不要漏）——
 * 否则模型输出里的 `command:workbench.*`、图片、HTML、表格会直接进 hover。
 * 这条分工是刻意的：清洗需要白名单，而白名单不进渲染层的签名（`03` §1.4 定死）。
 *
 * 规则逐条对应文档表格：
 * | 输入 | 处理 |
 * |---|---|
 * | `](command:` / `](http` 不在白名单 | 整条链接换成方括号里的文字 |
 * | `![](...)` 图片 | 删掉图片语法，保留 alt 文本 |
 * | `<...>` HTML 标签 | 转义成 `&lt;...&gt;` |
 * | `#` 开头的行 | 去掉 `#`，保留文字（只认 markdown 标题形态，见下） |
 * | 代码围栏 ` ``` ` | 删掉围栏行，内容改写成行内代码 |
 * | 表格分隔行 | 连同整段表格一起删除（表格在 500px 里必然横向溢出） |
 *
 * 两处对文档的细化（均经裁定保持）：
 * 1. `#` 行只在 `#` 后有空白或行尾时才当作标题（`HEADING_RE`）。文档说的
 *    「`#` 开头的行」在同节语境里指 markdown 标题；照字面去掉任意行首 `#`，会把
 *    C/C++ 的 `#define` / `#include` 改坏，那才是真 bug。
 * 2. 表格是「表头 + 分隔行 + 表体」整段删，而不是只删分隔行：保留表头和表体会在
 *    500px 里横向溢出，与文档的删除理由一致。
 *
 * 处理顺序：先行内（图片 → 链接 → HTML），再逐行（围栏 → 表格 → 标题）。
 * 图片必须先于链接，否则 `![x](y)` 会被链接规则吃成 `!x`。
 *
 * 这不是安全边界的全部——真正的边界是 `ALLOWED_COMMANDS` 与 `isTrusted`（`03` §3.3），
 * 这个函数只保证排版不越界、行数可控。
 */
export function sanitizeModelText(text: string, allowedCommands: readonly string[]): string {
  const allowed = new Set(allowedCommands);

  const withoutImages = text.replace(
    IMAGE_RE,
    (_match: string, alt: string) => alt,
  );

  const withoutLinks = withoutImages.replace(
    LINK_RE,
    (match: string, label: string, target: string) => {
      const trimmed = target.trim();
      if (trimmed.startsWith('command:')) {
        const command = (trimmed.slice('command:'.length).split('?')[0] ?? '').trim();
        return allowed.has(command) ? match : label;
      }
      // `](http` 一律不在白名单里（表里只列了 command 与 http 两种）。
      if (/^https?:/i.test(trimmed)) return label;
      // 其它目标（`file://`、相对路径、锚点）不在本规则表内，原样保留。
      return match;
    },
  );

  const withoutHtml = withoutLinks.replace(HTML_TAG_RE, (tag: string) =>
    tag.replace(/</g, '&lt;').replace(/>/g, '&gt;'),
  );

  // 逐行处理：围栏优先（围栏里的 `#`、`|` 都只是代码，不该被后面的规则改写）。
  const lines = withoutHtml.split('\n');
  const kept: string[] = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';

    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      continue; // 围栏行本身删除，不输出
    }

    if (inFence) {
      kept.push(line.trim() === '' ? '' : inlineCode(line));
      continue;
    }

    if (TABLE_SEP_RE.test(line)) {
      // 「整段删除」：先回退已保留的表格行（含表头），再跳过后面连续的表格行。
      // 段落边界（空行或不含 `|` 的行）为止；这是对文档表格的保守读法。
      while (kept.length > 0) {
        const previous = kept[kept.length - 1] ?? '';
        if (previous.trim() === '' || !previous.includes('|')) break;
        kept.pop();
      }
      while (i + 1 < lines.length) {
        const next = lines[i + 1] ?? '';
        if (next.trim() === '' || !next.includes('|')) break;
        i++;
      }
      continue;
    }

    kept.push(HEADING_RE.test(line) ? line.replace(HEADING_RE, '') : line);
  }

  return kept.join('\n');
}
