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
 * 2. L1 `why` 砍到 1 行
 * 3. L1 `what` 砍到 1 行
 * 4. 命令链接压成 2 字短标签（只在压缩真能减少行数时执行）
 * 5. **L0 永不砍**——它是「扫一眼」的全部价值，砍掉就等于卡片没内容
 * 砍过任何东西后，卡片底部补一行灰字入口（`01` §5.2 排版规则 4：被截断的字段
 * 末尾不补省略号，改用「更完整的说明在侧边栏」这条出口）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 三种块的身份（`03` §2.5.1 / §6）
 * ─────────────────────────────────────────────────────────────────────────
 * - `symbol`：`symbolProvider` 同步返回的那块，只陈述**恒定事实**（标题、种类与位置、
 *   定义跳转）。硬要求：**绝不能出现「正在解释」「加载中」这类时效性文字**——
 *   多 provider 的结果是累加的（`03` §2.3），这种话一旦写进去，内容到达后也删不掉。
 * - `content`：`contentProvider` 返回的解释块，带 L0 / L1 / 脚注 / 命令链接。
 * - `offline`：鉴权失败、网关不可达、超时等失败路径的短块。它也要能单独读懂，
 *   所以必须自带标题、位置和一句明确提示（提示文案放在 `l0`，这是模型结构里
 *   唯一的自由文本位）。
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
 * `hoverAi.openEditorPanel`（极简卡片的「展开」）由另一条线注册。**它还没注册时也
 * 必须留在白名单里**：白名单是「允许被点击」的上限，不是「一定存在」的清单；命令
 * 不存在时 VS Code 只会提示命令未找到，不会执行任何危险动作。真正的优雅降级在
 * `renderHoverCompact` 里按「命令是否在白名单」决定渲染成链接还是纯文本，覆盖的是
 * 白名单被收窄（或未来拆分白名单）的情形。
 */
export const ALLOWED_COMMANDS: readonly string[] = Object.freeze([
  'hoverAi.openPanel', // 打开侧边栏并定位到这个符号
  'hoverAi.openEditorPanel', // 在编辑器区（Beside）打开讲解，带 L1/L2/L3 分级切换（极简卡的「展开」）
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
  // 压缩态取「编辑」；极简卡片的「展开」是另一条渲染路径的固定文案，不走这张表。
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
  return room <= 0 ? '' : text.slice(0, room);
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
 */
function renderOfflineBlock(vm: HoverViewModel): string[] {
  const blocks = [titleLine(vm.title), vm.subtitle, normalize(vm.l0) ?? OFFLINE_FALLBACK_HINT];
  for (const footnote of termFootnotes(vm.terms ?? [])) blocks.push(footnoteLine(footnote));
  if (vm.links.length > 0) {
    blocks.push(vm.links.map((link) => renderLink(link)).join(LINK_SEPARATOR));
  }
  return blocks;
}

/**
 * 内容块：标题 + 副标题 + L0 + L1（若有）+ 脚注 + 链接行 +（截断时）灰字入口。
 *
 * 预算裁剪见文件头；`maxLines <= 0` 按不限行处理（`hoverAi.hoverMaxLines` 默认 0 =
 * 由调用方按字号算出，走到这里时应当已经是正数，这里的兜底只是不让 0 变成「全砍」）。
 */
function renderContentBlock(vm: HoverViewModel, opt: RenderOptions): string[] {
  const l0 = normalize(vm.l0);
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

  // 固定砍序（文件头第 1–4 条）。每一步只做一次、做完重新量；L0 不在任何分支里，
  // 它只在最后按原样渲染，这是「L0 永不砍」在代码层面的唯一实现点。
  for (;;) {
    if (measure() <= budget) break;

    if (state.footnotes.length > 0) {
      state.footnotes.pop();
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

    // 剩下的都不可砍（标题、L0、链接本身、灰字入口）。宁可超高也不要删内容。
    break;
  }

  const blocks = [titleLine(vm.title), vm.subtitle];
  // 低置信度提示紧跟副标题：内容块没有「定位到本行」那一行（那是符号块的事），
  // 所以读者确认「这是什么、在哪一行」之后紧接着看到「这行的位置可能不准确」，
  // 与符号块里的同一句提示保持同样的阅读顺序。`high` / 缺省时不加任何字符。
  if (isLowConfidence(vm.confidence)) blocks.push(LOW_CONFIDENCE_NOTE);
  if (l0 !== null) blocks.push(l0);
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
 * 极简卡片的总行数硬上限：**3 行正文 + 1 个空行**。
 *
 * 为什么单独定一条预算、而不是复用 `hoverMaxLines`（6–14 行）：极简形态存在的意义
 * 就是把「扫一眼」压到最短——用户默认只想要「这是什么、一句话、想看细节点哪」，
 * 而按字号自动算出来的 10 行预算是给完整版（L0+L1+术语脚注+命令行）用的。两套形态
 * 共用一个预算，就等于没有任何一个形态真正「极简」。
 *
 * 「3 行」的构成（`renderHoverCompact` 按这个顺序排，缺字段时整行跳过、不占位）：
 * 1. 标题行：`` `符号名` · 种类 ``；
 * 2. L0 的一句话；
 * 3. 定义位置行（副标题里有 `path:line` 时才渲染，**不新增字段**）；
 * 4. 「展开」命令链接。
 * 超过 3 行时**先丢定义位置**（它是可选信息），「展开」链接与 L0 不进砍序——
 * 前者是这一形态的唯一出口，后者是「扫一眼」的全部价值。
 *
 * 空行是块间隔（调用方 `join('\n\n')` 的产物），单独计数是为了让测试能精确钉住
 * 「3 行 + 1 空行」这个契约：3 行正文折成 1 个空行，就是极简卡片在 hover 里的全部高度。
 */
export const COMPACT_MAX_LINES = 3;

/** 极简形态里「展开」链接的兜底命令（分级视图那条线还没注册新命令时用它）。 */
const COMPACT_EXPAND_FALLBACK = 'hoverAi.openPanel';

/** 极简形态里「展开」链接的默认命令（点到编辑器区的分级视图）。 */
const COMPACT_EXPAND_COMMAND = 'hoverAi.openEditorPanel';

/** 极简形态里「展开」链接的文案（`01` §6.1：hover 里长内容的唯一可靠出口）。 */
const COMPACT_EXPAND_LABEL = '展开 L1 · L2 · L3';

/**
 * 退到 `hoverAi.openPanel` 时的文案。
 *
 * 为什么不能沿用 `COMPACT_EXPAND_LABEL`：兜底命令打开的是侧边栏面板（今天的完整解释），
 * 不是分级视图，写「展开 L1 · L2 · L3」会让读者以为那里能逐层看。三种降级文案按
 * 「实际会打开什么」区分：分级视图 → 完整链路、面板 → 只写「展开」、命令不可点 → 纯文本。
 */
const COMPACT_EXPAND_FALLBACK_LABEL = '展开';

/** 两个命令都不在白名单时渲染成的纯文本（不刻意指出「命令不可用」，读者只关心能展开）。 */
const COMPACT_EXPAND_PLAIN = '展开';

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
 * 从副标题里拆出「种类」与「定义位置」。
 *
 * 为什么从副标题拆、而不是给 `HoverViewModel` 加字段：任务明确要求「不要新增字段」，
 * 而位置信息**本来就在**副标题里——`symbolSubtitle` 统一拼成 `函数 · a.cpp:268`
 * （没有种类时是 `a.cpp:268`）。再存一份就是同一事实两处来源，迟早漂移。
 *
 * 拆法与 `symbolSubtitle` 的拼法严格互逆：
 * - 最后一个 ` · ` 之前是种类（可选），之后是位置；
 * - 位置必须匹配 `path:line`（末尾冒号 + 数字），否则视为「没有定义位置」，
 *   避免把「函数 · 无法定位」这种文案误当成路径渲染出去。
 *
 * `subtitle` 是代码构造的（不是模型输出），所以这里不需要走 `sanitizeModelText`；
 * 但渲染时仍只把它当纯文本拼进行里，不放进链接目标。
 */
function splitSubtitle(subtitle: string): { kind: string | null; definition: string | null } {
  const last = subtitle.lastIndexOf(SUBTITLE_SEPARATOR);
  const head = last >= 0 ? subtitle.slice(0, last) : '';
  const tail = (last >= 0 ? subtitle.slice(last + SUBTITLE_SEPARATOR.length) : subtitle).trim();
  const kind = head.trim() === '' ? null : head.trim();
  return { kind, definition: DEFINITION_RE.test(tail) ? tail : null };
}

/** 极简形态的标题行：`code` 格式的符号名 + 类型/种类（不重复文件名与行号）。 */
function compactTitleLine(vm: HoverViewModel, kind: string | null): string {
  // 用行内代码（反引号）而不是 `**粗体**`：悬停里代码色带底色，标识符一眼可辨，
  // 与符号块第三行 `**AI 解释** · \`name\`` 里符号名的写法一致；粗体在灰底悬停框里
  // 和普通正文的区分度不够。`inlineCode` 是渲染层已有的函数（反引号串长自动兜底），
  // 这里复用它而不是手写一对反引号，避免符号名里本来就有反引号时把标记弄断。
  //
  // 取不到种类时写「符号」而不是留空：第一行的格式是「符号名 + 种类」，空着会让
  // 读者以为后面还有内容没加载出来。`kindLabel === null` 的两条真实来源是
  // 「抽取还没拿到种类」与「离线/额度块」，两种都不该让第一行变成半句。
  return `${inlineCode(vm.title)} · ${kind ?? '符号'}`;
}

/**
 * 极简悬停卡片（默认形态）。
 *
 * 与 `renderHoverModel` 的关系：**并列的两个入口，不是同一函数的开关**。完整版被
 * `test/unit/render.test.ts` 逐字节钉住，任何改动都必须让老用例显式变红；极简版是
 * 新增形态，它有自己的一套契约（3 行上限、缺字段不占位、命令不在白名单时退化成
 * 纯文本）。把两者做成一个带 `compact` 标志的函数，会让完整版的每个分支都多一层
 * 「极简时怎么走」的判断，而完整版恰恰是最不能有行为漂移的那一个。
 *
 * 行序（见 `COMPACT_MAX_LINES` 的注释）：
 * 1. 标题行；
 * 2. L0（为空则整行跳过，**不占位**）；
 * 3. 定义位置（副标题里没有 `path:line` 就跳过）；
 * 4. 「展开」链接。
 *
 * **总行数硬上限 3**：先丢定义位置（`COMPACT_MAX_LINES` 的说明），L0 与「展开」永不砍。
 *
 * 命令降级：首选 `hoverAi.openEditorPanel`；不在白名单时退到 `hoverAi.openPanel`；
 * 两个都不在时渲染成纯文本「展开」（不带括号、不带命令名）。**这也覆盖「新命令还没
 * 注册」的过渡期**：白名单是这条路径唯一的输入，调用方可以用它表达「这个命令现在
 * 不可点」。
 *
 * 链接参数：**复用 `vm.links` 里 `openPanel` 那条的身份参数**，不重新构造。理由是
 * `contentLinks` 已经把「生成这张卡片时」的符号身份（文档 URI / 名称 / 行号）编好了，
 * 极简卡的展开就是「打开这个符号的分级视图」，两者需要的是同一份身份。让命令在
 * 点击时再读光标是不行的——用户悬停后可能已经移开（与 `contentLinks` 的注释同一理由）。
 * 参数只来自代码构造的 `ref`，不含用户可编辑文本，因此不违反「链接目标不得放用户
 * 输入」这条约束。拿不到身份（`links` 里没有 `openPanel`）时退化为不带参数。
 */
export function renderHoverCompact(
  vm: HoverViewModel,
  opt: CompactRenderOptions = {},
): string[] {
  const allowed = new Set(opt.allowedCommands ?? ALLOWED_COMMANDS);

  // 极简形态只服务于「有内容可看」的内容块。符号块本来就是三行恒定事实，保持原样；
  // 离线 / 额度块必须自包含（`03` §6.1 的硬要求），砍到三行会把唯一的出路丢掉。
  if (vm.kind !== 'content') return renderHoverModel(vm, { maxLines: 0, maxWidthPx: 500 });

  const { kind, definition } = splitSubtitle(vm.subtitle);

  const title = compactTitleLine(vm, kind);
  const definitionLine = definition === null ? null : `定义位置：${definition}`;

  // 「展开」是唯一出口：首选命令不在白名单就退到 `openPanel`；两个都没有时降级成
  // 纯文本。降级后用户仍能看到「这里可以展开」这件事，只是点不动——比整行消失好。
  const expandCommand = allowed.has(COMPACT_EXPAND_COMMAND)
    ? COMPACT_EXPAND_COMMAND
    : allowed.has(COMPACT_EXPAND_FALLBACK) ? COMPACT_EXPAND_FALLBACK : null;
  // 身份参数取 `contentLinks` 已经挂在 `openPanel` 上的那一份（见函数注释）。
  const identity = vm.links.find((link) => link.command === COMPACT_EXPAND_FALLBACK)?.args ?? [];
  const encoded = expandCommand === null ? null : encodeArgs(identity);
  const target = expandCommand === null
    ? null
    : encoded === null ? `command:${expandCommand}` : `command:${expandCommand}?${encoded}`;
  const expandLine = target === null
    ? COMPACT_EXPAND_PLAIN
    : `[${expandCommand === COMPACT_EXPAND_COMMAND ? COMPACT_EXPAND_LABEL : COMPACT_EXPAND_FALLBACK_LABEL}](${target})`;

  // 先按「全都要」排，再按硬上限裁剪。裁剪只允许丢定义位置——标题、L0、「展开」
  // 一个都不能少，所以这里的顺序就是「谁最不值得占一行」的顺序。
  //
  // **L0 必须先压成单行**：`vm.l0` 来自模型输出，`sanitizeModelText` 只删 Markdown
  // 标记、不折叠换行（`sanitizeField` 只 `trim()`）。模型偶尔会把一句话写成两行，
  // 那样 `lines.length` 仍然只算 1，渲染出来却多一行——3 行上限就被绕过。压成单行
  // 是这一形态的契约承担，不是对模型输出的额外改写（完整版 `renderHoverModel` 保留
  // 原样，那里有 `maxLines` 兜底）。
  const l0 = normalize(vm.l0);
  const l0Line = l0 === null ? null : l0.replace(/\s*\n\s*/g, ' ');

  const lines = [title];
  if (l0Line !== null) lines.push(l0Line);
  if (definitionLine !== null) lines.push(definitionLine);
  lines.push(expandLine);

  if (lines.length > COMPACT_MAX_LINES && definitionLine !== null) {
    lines.splice(lines.indexOf(definitionLine), 1);
  }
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
