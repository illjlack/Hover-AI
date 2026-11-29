/**
 * 评估集的**裁判**：把「样本 + 模型输出 + 源码片段」交给一个更强的模型打分
 * （契约：`docs/notes/m2-contracts.md` §4；下面简称「契约 §4」）。
 *
 * **按内容层决定打几个维度**（裁定 48，`docs/notes/m2-status.md`）：
 * - **L0 / L1**：`accuracy` + `friendly` 两维；prompt 里**没有** risk 锚点，也**不注入**
 *   `{{risk_hints}}`。理由：这两层 schema（`FIELD_CHAR_LIMITS` 的 `L0 {text}` /
 *   `L1 {what, why}`）没有承载风险的字段，强制打 risk 只能是系统性 1 分。
 * - **L2 / L3 / L4**：`accuracy` + `friendly` + `risk` 三维（与 `judge-v1` 一致）。
 *
 * 本模块只做四件事，每一件都对应契约里的一节：
 *   1. 固定 prompt（三维 `JUDGE_SYSTEM_PROMPT`/`JUDGE_USER_TEMPLATE` + 两维
 *      `JUDGE_SYSTEM_PROMPT_L0L1`/`JUDGE_USER_TEMPLATE_L0L1`，契约 §4.3 + 裁定 48）；
 *   2. 拼 prompt（`buildJudgePrompt` / `judgeLayerPrompt`，纯函数）；
 *   3. 解析裁判输出（`parseJudgeOutput(raw, layer)`，**永不抛错**，契约 §4.4）；
 *   4. 跑一次裁判调用（`judgeSample`，含 malformed 重试 1 次，契约 §4.5）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 一、为什么 prompt 是模块级常量，而不是函数里拼
 * ─────────────────────────────────────────────────────────────────────────
 * 裁判 prompt 是「尺子」：它的字面内容一变，历史分数就不可比（契约 §4.3）。把它写成
 * 常量 + 版本号 + sha256 指纹，才能让报告与基线对得上「这轮用的是哪把尺子」。
 * 因此**禁止**在 `run.ts` 或任何别处拼第二份 prompt——要改就改这里并升 `judge-v2`。
 * （裁定 48 新增两维模板，属于尺子变更，故版本从 `judge-v1` 升到 `judge-v2`。）
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 二、为什么不传 temperature（与契约 §4.1 参数表的字面相反）
 * ─────────────────────────────────────────────────────────────────────────
 * 契约 §4.1 的参数表写 `temperature: 0`，但本模块**不**把 `temperature` 放进
 * `complete()` 的入参：`LlmClient.complete` 缺省时取 `RuntimeConfig.temperature`
 * （`src/core/llm/client.ts` L201），而裁判客户端由 CLI 用
 * `makeConfig({ model: 'qwen3.8-flash', temperature: 0 })` 构造（契约 §2.5 第 5 条 /
 * §4.1「常量与构造」）。两者达成的是同一个效果：请求体里的 `temperature` 恒为 0。
 *
 * 为什么取「配在 config 里」而不在调用处覆盖：契约 §4.1 的正文同时写了「由
 * RuntimeConfig 给 temperature」，与参数表冲突时以「单一来源」做法为准——温度是
 * 客户端的属性，调用处再传一次就有两个来源，将来改一处忘另一处。M1 的解释链路
 * （`explain.ts`）也是「不传 temperature」的写法，保持一致。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 三、为什么解析要自己做重复键检测
 * ─────────────────────────────────────────────────────────────────────────
 * 2026-11-27 探针实测（契约 §4.4）：模型会偶发输出
 * `{"accuracy":5, …, "risk":5, "accuracyReason":"", "riskReason":"…"}`——重复键。
 * `JSON.parse` **静默取最后一个值**，不报错，于是「前面的正确分被空值覆盖」这件事
 * 完全不可见。`response_format: json_object` 只保证语法合法，不保证键唯一。
 * 所以本文件在 `JSON.parse` **之前**自己扫一遍顶层键，见 `topLevelKeys()`。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 四、malformed 重试 1 次，gateway-error 不重试（契约 §4.5）
 * ─────────────────────────────────────────────────────────────────────────
 * - `LlmClient.complete` 内部已经对 5xx/超时重试 `maxRetries`（默认 2）次，故传输
 *   层失败在这里**不再重试**，否则是第三层重试，单条样本最坏 9 次请求，会撞穿
 *   500 次上限（契约 §4.7）。
 * - 结构非法是「生成抖动」，同一 prompt 再来一次大概率合法；但只重试 1 次（不是 2），
 *   理由是同样的预算约束。重试的是**解析失败的输出**，不是失败的请求，语义不同。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 五、`httpCalls` 的计数口径（已知的偏保守）
 * ─────────────────────────────────────────────────────────────────────────
 * 契约 §4.7 要求按「实际发出的 HTTP 请求」计数，但 `LlmClient` 没有暴露内部重试
 * 次数（`CompletionResult` 里没有该字段，M1 契约已冻结）。本模块只能按**逻辑调用**
 * 计数：每次 `complete()` 记 1，malformed 重试再加 1。`complete()` 内部因 5xx 重试
 * 而多发的那 1~2 次**未计入**，于是 `httpCalls` 偏低（保守：500 次上限会晚一点触发）。
 * 这是契约 §7.2 第 3 条已承认的限制，不是本文件的疏漏；`judgeSample` 内的累加点
 * 也写了同一条说明，因为 `run.ts` 会 `sum(httpCalls)` 得到 `Report.calls`。
 */

import { createHash } from 'node:crypto';

import type { ChatMessage, CompleteOptions, CompletionResult, CompletionUsage, LlmClient } from '../src/core/llm/client.ts';
import { GatewayError } from '../src/core/llm/errors.ts';
import type { LayerName } from '../src/core/llm/schema.ts';
import type { EvalSample, JudgeCallResult, JudgeScore, JudgeScores } from './types.ts';

/** 裁判 prompt 版本。改一个字必须 +1，并重跑基线（契约 §4.3）。 */
export const JUDGE_PROMPT_VERSION = 'judge-v2' as const;

/**
 * 裁判输出的 `max_tokens`（契约 §4.2）。
 *
 * 输出只有 3–4 个短字段（2–3 个 1–5 的整数 + 一句 ≤60 字理由），按 `maxTokensFor(60)`
 * 约 89 token，加 JSON 外壳约 130；取 300 留一倍余量，同时不让模型把理由写长
 * （裁判耗时直接计入整轮时长，实测均值 1.36s）。
 *
 * **不按层表取，也不随层变**：裁定 48 让裁判按层决定**打几个维度**，但输出仍只有
 * 几个短字段，300 对两维与三维都够。`layerMaxTokens` 的键域是 L0–L4，把它塞进
 * `CompleteOptions.layerId` 会按错的层封顶。因此 `judgeSample` 总是显式传 `maxTokens`，
 * 且**不给 `layerId`**（`input.layer` 只用于选 prompt 模板）。
 */
const DEFAULT_JUDGE_MAX_TOKENS = 300;

/** 单条样本 `raw` 的保存上限（契约 §1.4：截断到 2000 字符，供人工复核）。 */
const MAX_RAW_CHARS = 2000;

/** 一次裁判调用的总尝试次数：首次 + malformed 重试 1 次（契约 §4.5）。 */
const MAX_JUDGE_ATTEMPTS = 2;

/** 源码片段超过此行数时折叠（契约 §4.3：取前 120 行 + 后 80 行）。 */
const EXCERPT_MAX_LINES = 200;
const EXCERPT_HEAD_LINES = 120;
const EXCERPT_TAIL_LINES = 80;

/**
 * 裁判 prompt 的 system 段全文（三维版：L2 / L3 / L4 使用；逐字常量，禁止在别处拼第二份）。
 *
 * 契约 §4.3 列出的六条要点缺一不可：角色、三个维度的锚点、「不判解释深度」、
 * `riskHints` 只是参考不是答案、输出纪律、禁止分维度理由键。第 6 条直接来自
 * 探针实测的坏输出（重复键 `accuracyReason`），是 prompt 侧的第一道防线。
 *
 * **L0/L1 不用这一段**：那两层 schema 没有风险字段（`FIELD_CHAR_LIMITS` 的
 * `L0 {text}` / `L1 {what, why}`），裁判打 risk 分只能是系统性下限（裁定 48：
 * 20 条全 L1 时 risk 均分 1.25，16/20 挤在 1 分）。两层用下面的
 * `JUDGE_SYSTEM_PROMPT_L0L1`（两维）。
 */
export const JUDGE_SYSTEM_PROMPT = `你是一名严格的评审员，评审的对象是「面向零项目基础工程师的代码解释」。你要给这份解释打三个 1–5 分的维度分，并用一句话说明理由。

三个维度的判分锚点：

1. accuracy（准确性）：解释是否与代码事实一致。请把解释里的每一句说法与下面给出的源码片段**逐条对照**：调用关系、返回值的语义、并发/生命周期假设、数据结构的方向，只要与源码片段不符就算说错。源码片段里没有的东西，如果被当成事实断言，也算说错。源码片段够不到的部分（该符号之外的文件），不要自行推断为错，只按片段内可见的事实判。
2. friendly（可读性）：零项目基础的新人能否看懂。术语有没有解释、是否从「做什么」讲到「为什么」、句子是否通顺连贯。术语堆砌、只有结论没有过程、默认读者已知项目背景，都该低分。
3. risk（风险提示）：是否指出了真实的使用约束（线程/并发限制、生命周期、前置条件、性能代价、失败路径），而**不只是**「注意异常」「注意兼容」这类无信息量的空话。只说空话得 1–2 分；指出与源码事实相符的具体约束得 4–5 分。

评审纪律：

- 只看「有没有说错」与「讲不讲得清」，**不评判解释深度够不够**。深度由解释的层级决定，不是这份解释的过错。
- 用户消息里「标注人给的风险参考」是标注人提供的约束参考，**不是标准答案**：解释提到等价的约束即算提到，不必逐字一致；解释没提到也不因此扣 accuracy 的分，只影响 risk 的分数。

输出纪律（必须严格遵守）：

- 只输出**一个 JSON 对象**，不要代码围栏，不要任何解释文字，不要在 JSON 前后附加内容。
- 四个键必须恰好是 accuracy、friendly、risk、reason，**每个键只出现一次**。
- accuracy、friendly、risk 三个值必须是 1 到 5 的**整数**（不能是字符串，不能带小数，不能超出范围）。
- reason 必须是**一句非空中文**，说明为什么这么打分，不超过 60 字。
- **禁止**输出 accuracyReason、friendlyReason、riskReason 之类的分维度理由键，只允许一个 reason。`;

/**
 * 裁判 prompt 的 system 段（两维版：**L0 / L1 专用**）。
 *
 * 与三维版的差别只有「维度集合」：这两层 schema 没有承载风险的字段，
 * 强制打 risk 分等于让裁判给一个无字段可写的东西评 1 分（裁定 48）。因此：
 * - 只打 `accuracy` + `friendly`；
 * - 全文**不出现** risk / 风险 字样与 `{{risk_hints}}` 段（注入了却说不该写会给裁判矛盾指令）；
 * - 明确写「该层承载不了使用约束，不要因此扣分」，把两层没有 risk 这件事说成**正常**而非缺陷。
 *
 * 改这一段同样要升 `JUDGE_PROMPT_VERSION`（两段 prompt 都参与 `judgePromptSha256`）。
 */
export const JUDGE_SYSTEM_PROMPT_L0L1 = `你是一名严格的评审员，评审的对象是「面向零项目基础工程师的代码解释」。当前解释属于 L0/L1 轻量层级，只输出「做什么 / 为什么」这类短说明，因此你只打两个 1–5 分的维度分，并用一句话说明理由。

两个维度的判分锚点：

1. accuracy（准确性）：解释是否与代码事实一致。请把解释里的每一句说法与下面给出的源码片段**逐条对照**：调用关系、返回值的语义、并发/生命周期假设、数据结构的方向，只要与源码片段不符就算说错。源码片段里没有的东西，如果被当成事实断言，也算说错。源码片段够不到的部分（该符号之外的文件），不要自行推断为错，只按片段内可见的事实判。
2. friendly（可读性）：零项目基础的新人能否看懂。术语有没有解释、是否从「做什么」讲到「为什么」、句子是否通顺连贯。术语堆砌、只有结论没有过程、默认读者已知项目背景，都该低分。

评审纪律：

- 只看「有没有说错」与「讲不讲得清」，**不评判解释深度够不够**。深度由解释的层级决定，不是这份解释的过错。
- 该层只有「做什么 / 为什么」两个字段，本身就承载不了线程、生命周期、性能代价等使用约束；**不要因为解释没写这些而扣分**——这不是它的过错。

输出纪律（必须严格遵守）：

- 只输出**一个 JSON 对象**，不要代码围栏，不要任何解释文字，不要在 JSON 前后附加内容。
- 三个键必须恰好是 accuracy、friendly、reason，**每个键只出现一次**。
- accuracy、friendly 两个值必须是 1 到 5 的**整数**（不能是字符串，不能带小数，不能超出范围）。
- reason 必须是**一句非空中文**，说明为什么这么打分，不超过 60 字。
- **禁止**输出 accuracyReason、friendlyReason 之类的分维度理由键，只允许一个 reason。`;

/** 裁判 prompt 的 user 段模板（三维版：L2 / L3 / L4；含 `{{...}}` 占位符，由 `buildJudgePrompt` 填充）。 */
export const JUDGE_USER_TEMPLATE = `【待评样本】
符号名：{{symbol_name}}
符号种类：{{symbol_kind}}
所在文件（副本）：{{file_path}}
行范围：{{line_range}}
样本类别标签：{{tags}}

【源码片段（该符号的行范围，已带行号）】
{{source_excerpt}}

【被评审的解释（模型输出）】
{{model_output}}

【标注人给的风险参考（不是标准答案）】
{{risk_hints}}

【输出】只输出 JSON：
{"accuracy": 1-5 的整数, "friendly": 1-5 的整数, "risk": 1-5 的整数, "reason": "一句话理由"}`;

/**
 * 裁判 prompt 的 user 段模板（两维版：**L0 / L1 专用**）。
 *
 * 与三维版的差别：**没有**「标注人给的风险参考」一段（`{{risk_hints}}`）——
 * system 段已说明该层不打 risk，再注入风险参考就是自相矛盾的指令（裁定 48 第 5 条）。
 * 其余占位符与三维版逐字相同。
 */
export const JUDGE_USER_TEMPLATE_L0L1 = `【待评样本】
符号名：{{symbol_name}}
符号种类：{{symbol_kind}}
所在文件（副本）：{{file_path}}
行范围：{{line_range}}
样本类别标签：{{tags}}

【源码片段（该符号的行范围，已带行号）】
{{source_excerpt}}

【被评审的解释（模型输出）】
{{model_output}}

【输出】只输出 JSON：
{"accuracy": 1-5 的整数, "friendly": 1-5 的整数, "reason": "一句话理由"}`;

/** L0/L1（两维）用的 system + user 模板对。 */
export interface JudgeLayerPrompt {
  system: string;
  userTemplate: string;
}

/**
 * 按内容层选裁判 prompt（裁定 48 方案 A 的唯一分派点）。
 *
 * - **L0 / L1**：只打 `accuracy` + `friendly`（两层 schema 无风险字段，见 `FIELD_CHAR_LIMITS`）；
 *   其 user 模板不含 `{{risk_hints}}`；
 * - **L2 / L3 / L4**：三维（含 `risk`），user 模板含 `{{risk_hints}}`，与 `judge-v1` 逐字一致。
 *
 * 为什么按层而不是「永远三维、聚合时裁掉」：永远三维会留下「裁判仍在给无意义的分」
 * 的垃圾数据，报告里那一列也容易被人误读成真实测量值（裁定 48 第 1 条的取舍）。
 *
 * 这是纯函数，不读全局状态，唯一用途是让 `buildJudgePrompt` 与 `judgePromptSha256`
 * 用同一把尺子选模板。
 */
export function judgeLayerPrompt(layer: LayerName): JudgeLayerPrompt {
  if (layer === 'L0' || layer === 'L1') {
    return { system: JUDGE_SYSTEM_PROMPT_L0L1, userTemplate: JUDGE_USER_TEMPLATE_L0L1 };
  }
  return { system: JUDGE_SYSTEM_PROMPT, userTemplate: JUDGE_USER_TEMPLATE };
}

/** 该层裁判是否打 risk 维度（L0/L1 为 false）。聚合与渲染都走这一个判据。 */
export function layerHasRiskDimension(layer: LayerName): boolean {
  return layer !== 'L0' && layer !== 'L1';
}

/** 缓存：sha256 只算一次（契约 §2.2「每次构建算一次，缓存结果」）。 */
let cachedPromptSha256: string | null = null;

/**
 * 两套 prompt 模板（三维 + 两维）按**固定顺序**拼接后的 sha256（hex 小写 64 字符）。
 *
 * 拼接方式就是**不加分隔符的字符串相加**：契约 §4.3 的措辞是「两段原文拼接」，
 * 加分隔符会引入一个契约没规定的字节，让指纹与别人按契约复算的结果对不上。
 *
 * 为什么要把两套都算进去：同一轮评估里不同层用的是不同 prompt（裁定 48），
 * 指纹必须覆盖**这轮可能用到的所有尺子**，否则「L2 换成三维模板」这种改动不会
 * 让指纹变化。顺序固定为 三维 system + 三维 user + 两维 system + 两维 user。
 */
export function judgePromptSha256(): string {
  if (cachedPromptSha256 === null) {
    cachedPromptSha256 = createHash('sha256')
      .update(
        JUDGE_SYSTEM_PROMPT +
          JUDGE_USER_TEMPLATE +
          JUDGE_SYSTEM_PROMPT_L0L1 +
          JUDGE_USER_TEMPLATE_L0L1,
        'utf8',
      )
      .digest('hex');
  }
  return cachedPromptSha256;
}

/** 裁判调用的输入。 */
export interface JudgeInput {
  sample: EvalSample;
  /**
   * 本条样本的内容层。**裁判必须知道层**：裁定 48 要求按层决定打几个维度
   * （L0/L1 两维、L2/L3/L4 三维），`buildJudgePrompt` 据此选 system/user 模板。
   *
   * 旧注释「刻意不传 layerId 是因为裁判不属于任何内容层」在裁定 48 后**不再成立**：
   * 裁判评的是「某一层的输出」，维度集合本来就取决于那一层有没有对应字段。
   *
   * **注意**：这里传 `layer` 只影响 **prompt 模板**，**不影响 `maxTokens`**。
   * 裁判的 `maxTokens` 仍由 `judgeSample` 显式传（见 `DEFAULT_JUDGE_MAX_TOKENS` 注释），
   * 绝不把 `layer` 塞进 `CompleteOptions.layerId`（那会按错的层表封顶）。
   */
  layer: LayerName;
  /** 模型输出的字段（已按层解析）；不可解析时用 rawText */
  fields: Record<string, string> | null;
  rawText: string;
  /** 样本符号所在源码片段（该符号的行范围，已带行号），供裁判核对事实 */
  sourceExcerpt: string;
  /**
   * 符号种类（`function` / `method` / `class` / `macro` …），由 `run.ts` 从
   * `findSymbolAt` 的 `kindTag` 传入；缺省时渲染「（样本未提供）」。
   *
   * 为什么必须有：裁判要判断「这个解释对一个 method 是否讲清了职责边界」，
   * 而方法的约束（能否被重写、是否需要实例状态）与自由函数不同。缺了它，
   * 100 条基线全部在一个缺信息的状态下判分——这是实质缺陷，不是锦上添花。
   */
  symbolKind?: string;
  /**
   * 符号体的行范围（1-based，含两端），同样来自 `findSymbolAt`。
   * 缺省时退化为「样本第 N 行」（`sample.line` 是可靠的锚点行）。
   */
  lineRange?: { startLine: number; endLine: number };
  /**
   * 模型返回的术语列表（`parsed.terms`）。有则附在「被评审的解释」末尾一行，
   * 无则**整行省略**——渲染成 `terms: []` 只是噪音，不给裁判任何信息。
   */
  terms?: string[];
}

/**
 * 源码片段折叠（契约 §4.3）：超过 200 行时取前 120 + 后 80，中间标注省略行数。
 *
 * 为什么放在 `judge.ts` 而不是 `run.ts`：契约 §4.3 明文要求「截取实现放在 judge.ts，
 * 避免编排层两处切片段」。这里做成**兜底**——`buildJudgePrompt` 拿到多长的片段都
 * 不会把几千行塞进 prompt（那会让裁判耗时与成本失控），调用方给整段即可。
 */
function collapseExcerpt(excerpt: string): string {
  const lines = excerpt.split('\n');
  // 末尾换行会多出一个空元素，不算一行。
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (lines.length <= EXCERPT_MAX_LINES) return excerpt;

  const head = lines.slice(0, EXCERPT_HEAD_LINES);
  const tail = lines.slice(lines.length - EXCERPT_TAIL_LINES);
  const omitted = lines.length - EXCERPT_HEAD_LINES - EXCERPT_TAIL_LINES;
  return [...head, `…（省略 ${omitted} 行）…`, ...tail].join('\n');
}

/**
 * 模型输出渲染成给裁判看的正文（契约 §4.3 末：fields 非 null 时按层键序渲染，
 * 为 null 时直接放 rawText）。
 *
 * 键序就是 `fields` 的插入顺序（`parseLayerOutput` 按层 schema 顺序写入），不做排序——
 * 排序会让「上层模板要求先说 what 再说 why」这个顺序信息丢失。
 *
 * `terms` 有值时才追加一行；`[]` 或未提供**不产出任何字符**。为什么整行省略而不是写
 * `terms: []`：空数组不是「模型一个术语都没用」的证据（体验层不要求必须用术语），
 * 摆一个空行只会在 prompt 里加噪音，还可能被裁判误读成「术语使用不合格」。
 */
function renderModelOutput(
  fields: Record<string, string> | null,
  rawText: string,
  terms: string[] | undefined,
): string {
  const body =
    fields === null || Object.keys(fields).length === 0
      ? rawText
      : Object.entries(fields)
          .map(([name, value]) => `${name}：${value}`)
          .join('\n');

  // 过滤掉空串/纯空白项：`terms: [""]` 同样是噪音。
  const usableTerms = (terms ?? []).filter((term) => term.trim() !== '');
  if (usableTerms.length === 0) return body;
  return `${body}\nterms: ${usableTerms.join(', ')}`;
}

/** 把模板里的所有占位符替换成实参；遗漏的占位符会原样留在 prompt 里，便于单测发现。 */
function fillTemplate(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{\{([a-z_]+)\}\}/g, (whole, name: string) => values[name] ?? whole);
}

/** 拼 prompt。纯函数。按 `input.layer` 选三维或两维模板（裁定 48）。 */
export function buildJudgePrompt(input: JudgeInput): { system: string; user: string } {
  const { sample } = input;
  const { system, userTemplate } = judgeLayerPrompt(input.layer);

  // 两维模板（L0/L1）里没有 `{{risk_hints}}` 占位符，`fillTemplate` 不会用到它；
  // 为三维模板准备的 riskHints 值在这里一并给出不会漏进两维 prompt（模板里没这个洞）。
  const user = fillTemplate(userTemplate, {
    // 符号名：样本用 rangeHint 记录「期望命中的符号名」（契约 §1.1），它是这里唯一的来源。
    symbol_name: sample.rangeHint === '' ? '（样本未提供）' : sample.rangeHint,
    // 符号种类：由 run.ts 从 findSymbolAt 的 kindTag 传入（见 JudgeInput 注释）。
    // 缺省时明说「未提供」，**不拿 lang（cpp/c/ts）冒充**「函数/类/宏」误导裁判。
    // 空串/纯空白与 undefined 等价：都是「没有可用信息」，渲染成空白行会让裁判以为漏读。
    symbol_kind: input.symbolKind !== undefined && input.symbolKind.trim() !== ''
      ? input.symbolKind
      : '（样本未提供）',
    file_path: sample.file,
    // 行范围：有 findSymbolAt 的起止行就用 `L12–L20（共 9 行）`，否则退回锚点行。
    // 用连字符 `–`（en dash）而不是 `-`，避免与代码里的减号混淆。
    line_range:
      input.lineRange === undefined
        ? `样本第 ${sample.line} 行`
        : `L${input.lineRange.startLine}–L${input.lineRange.endLine}（共 ${input.lineRange.endLine - input.lineRange.startLine + 1} 行）`,
    tags: sample.tags.length === 0 ? '（无）' : sample.tags.join('、'),
    source_excerpt: collapseExcerpt(input.sourceExcerpt),
    model_output: renderModelOutput(input.fields, input.rawText, input.terms),
    risk_hints:
      sample.expect.riskHints.length === 0
        ? '（标注人未提供）'
        : sample.expect.riskHints.map((hint) => `- ${hint}`).join('\n'),
  });

  return { system, user };
}

/** 解析裁判输出。不抛错，用返回值表达失败原因（契约 §4.4）。 */
export type JudgeParseResult =
  | { ok: true; scores: JudgeScores }
  | {
      ok: false;
      failureKind: 'duplicate-key' | 'bad-json' | 'out-of-range' | 'empty-reason' | 'not-object';
    };

/**
 * 剥掉 ```json 围栏。与 `src/core/llm/schema.ts` 的 `parseJsonObject` 用同一对正则，
 * 否则「解析层认、评估层不认」会变成两套尺子（契约 §7.4 末条）。
 */
function stripFences(raw: string): string {
  return raw.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
}

/**
 * 扫出 JSON 顶层（深度 1）的所有键名；找不到 `{` 时返回 null。
 *
 * 契约 §4.4 的做法 A：手写字符串状态机，只认深度为 1 的键。
 * - 不检查嵌套对象里的键：裁判 schema 是扁平的，嵌套里的重名与本次判定无关；
 * - 必须处理 `\` 转义与字符串里出现的 `{`/`}`/`"`，否则值里带花括号就会把深度算错。
 *
 * `JSON.parse` 的 reviver **做不到这件事**（契约 §4.4 做法 B 的说明）：重复键在
 * reviver 被调用之前就已经被丢弃，只有一个最终值可见。
 */
function topLevelKeys(text: string): string[] | null {
  const start = text.indexOf('{');
  if (start < 0) return null;

  const keys: string[] = [];
  let depth = 0;
  /** 当前位置是否「应当出现一个键」：`{` 之后、深度 1 的 `,` 之后。 */
  let expectKey = false;
  let i = start;

  while (i < text.length) {
    const ch = text[i];

    if (ch === '"') {
      const keyStart = i + 1;
      i += 1;
      while (i < text.length) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === '"') break;
        i += 1;
      }
      if (depth === 1 && expectKey) {
        keys.push(text.slice(keyStart, i));
        expectKey = false;
      }
      i += 1;
      continue;
    }

    if (ch === '{' || ch === '[') {
      depth += 1;
      if (depth === 1) expectKey = true;
      i += 1;
      continue;
    }

    if (ch === '}' || ch === ']') {
      depth -= 1;
      i += 1;
      if (depth <= 0) break;
      continue;
    }

    if (ch === ',' && depth === 1) {
      expectKey = true;
      i += 1;
      continue;
    }

    i += 1;
  }

  return keys;
}

/** 三维层（L2/L3/L4）输出必须恰好有的键。 */
const REQUIRED_KEYS_3D = ['accuracy', 'friendly', 'risk', 'reason'] as const;
/** 两维层（L0/L1）输出必须恰好有的键。 */
const REQUIRED_KEYS_2D = ['accuracy', 'friendly', 'reason'] as const;
/** 两维层若多给了这个键，视为「模型未守 schema」，按 bad-json 处理（见下）。 */
const RISK_KEY = 'risk';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 解析一次裁判输出。`layer` 决定必须出现的键集合（裁定 48）：
 * - **L0 / L1**：`{accuracy, friendly, reason}`。多给 `risk` 键 → `bad-json`
 *   （理由同下「键集合精确相等」：多一个键说明模型没有遵守本次 schema，它的分数也不可信；
 *   而且 L0/L1 的 risk 根本不该被打分，容忍它等于把无意义的分数放回报告）；
 * - **L2 / L3 / L4**：`{accuracy, friendly, risk, reason}`，与 `judge-v1` 一致。
 *
 * 顺序按契约 §4.4 固定，**不能调换**：
 *   1. 重复键检测（在 `JSON.parse` 之前，因为 parse 之后信息已丢失）；
 *   2. `JSON.parse`（失败时按 `parseJsonObject` 的口径先剥围栏再试一次）；
 *   3. 顶层必须是对象 → `not-object`；
 *   4. 键集合**精确等于**该层要求的键（多一个也算坏，理由见契约 §4.4 第 2 步：多余键
 *      意味着模型没守 schema，它的分数也不可信）；
 *   5. 该层的维度是 1–5 的**整数**（字符串 `"4"` 不隐式转换）→ `out-of-range`；
 *   6. `reason` 是非空字符串 → `empty-reason`。
 *
 * 返回值里 `risk` 在 L0/L1 是 `null`（语义「不适用」，见 `JudgeScores.risk` 的类型注释）。
 *
 * 任何失败都通过返回值表达，**永不抛错**：抛错会让调用方在 `try/catch` 里丢掉
 * `failureKind`，而报告必须逐条说清「这次裁判为什么无效」（契约 §4.5 末）。
 */
export function parseJudgeOutput(raw: string, layer: LayerName): JudgeParseResult {
  const withRisk = layerHasRiskDimension(layer);
  const requiredKeys: readonly string[] = withRisk ? REQUIRED_KEYS_3D : REQUIRED_KEYS_2D;

  // 第 1 步：重复键。围栏先剥掉，否则围栏里的反引号不影响扫描，但保持一致总没错。
  const keys = topLevelKeys(stripFences(raw));
  if (keys !== null) {
    const seen = new Set<string>();
    for (const key of keys) {
      if (seen.has(key)) return { ok: false, failureKind: 'duplicate-key' };
      seen.add(key);
    }
  }

  // 第 2 步：JSON.parse。与 `parseJsonObject` 相同：先原样试，失败再剥围栏试。
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // 两个异常都不向上抛：失败原因用返回值表达（抛错会丢掉 failureKind）。
    try {
      parsed = JSON.parse(stripFences(raw));
    } catch {
      return { ok: false, failureKind: 'bad-json' };
    }
  }

  // 第 3 步：顶层对象。
  if (!isRecord(parsed)) return { ok: false, failureKind: 'not-object' };

  // 第 4 步：键集合精确相等。缺键与多键都归 bad-json（契约 §4.4 第 2 步）。
  // L0/L1 多给 risk 也在这里被挡下（它不在 requiredKeys 里，且长度对不上或有多余键）。
  const actualKeys = Object.keys(parsed);
  if (actualKeys.length !== requiredKeys.length) return { ok: false, failureKind: 'bad-json' };
  for (const key of requiredKeys) {
    if (!Object.prototype.hasOwnProperty.call(parsed, key)) return { ok: false, failureKind: 'bad-json' };
  }
  // 显式再挡一次：两维层里出现 risk 键，即便长度凑巧相等（如少了 friendly 多了 risk，
  // 长度同为 3）也必须是 bad-json——上面的长度检查对这种情况不可靠。
  if (!withRisk && Object.prototype.hasOwnProperty.call(parsed, RISK_KEY)) {
    return { ok: false, failureKind: 'bad-json' };
  }

  // 第 5 步：该层的分数。`typeof === 'number'` 连同 `Number.isInteger` 一起挡掉
  // 字符串 `"4"`、小数 `4.5`、`NaN` 与超范围。
  const dimensions = withRisk
    ? (['accuracy', 'friendly', 'risk'] as const)
    : (['accuracy', 'friendly'] as const);
  const scores: Partial<Record<(typeof REQUIRED_KEYS_3D)[number], JudgeScore>> = {};
  for (const name of dimensions) {
    const value = parsed[name];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 5) {
      return { ok: false, failureKind: 'out-of-range' };
    }
    scores[name] = value as JudgeScore;
  }

  // 第 6 步：理由非空。
  const reason = parsed['reason'];
  if (typeof reason !== 'string' || reason.trim() === '') {
    return { ok: false, failureKind: 'empty-reason' };
  }

  return {
    ok: true,
    scores: {
      accuracy: scores.accuracy as JudgeScore,
      friendly: scores.friendly as JudgeScore,
      // 两维层没有 risk 键 → 记为 null（不适用），不是 0 分、不是采样缺失。
      risk: withRisk ? (scores.risk as JudgeScore) : null,
      reason,
    },
  };
}

/** 裁判调用选项。 */
export interface JudgeCallOptions {
  /** 本次请求的 max_tokens 上限（见契约 §4.2）；缺省 300，必须显式传，不依赖层表 */
  maxTokens?: number;
  signal?: AbortSignal;
}

function addUsage(total: CompletionUsage, next: CompletionUsage): CompletionUsage {
  return {
    promptTokens: total.promptTokens + next.promptTokens,
    completionTokens: total.completionTokens + next.completionTokens,
    cachedTokens: total.cachedTokens + next.cachedTokens,
    reasoningTokens: total.reasoningTokens + next.reasoningTokens,
  };
}

/**
 * 跑一次裁判调用（契约 §2.2 / §4.5）。
 *
 * 失败语义：
 * - 网络/网关失败**不抛**，包成 `status='gateway-error'`，`failureKind = err.kind`，
 *   用 `GatewayError.kind` 的取值（`'server'` / `'timeout'` / `'auth'` …），报告能据此
 *   区分「网关坏了」与「模型输出畸形」；
 * - 结构非法**不抛**，包成 `status='malformed'`，`failureKind` 是解析器的五种之一；
 * - 只有 deps 缺失这类**编程错误**才抛（例如没有 `LlmClient`、或 `complete()` 抛了
 *   非 `GatewayError` 的异常——那说明客户端实现有 bug，吞掉只会让问题挪到更难查的地方）。
 *
 * 重试：malformed 重试 1 次；gateway-error 不重试（`LlmClient` 内部已重试，见文件头四）。
 * 每次 `complete()` 记一次 `httpCalls`，malformed 重试再加一次（口径见文件头五）。
 */
export async function judgeSample(
  client: LlmClient,
  input: JudgeInput,
  opts: JudgeCallOptions = {},
): Promise<JudgeCallResult> {
  // deps 缺失是编程错误（调用方组装错了），不是运行期可恢复的失败：直接抛。
  if (client === null || client === undefined || typeof client.complete !== 'function') {
    throw new TypeError('judgeSample 需要 LlmClient 实例：client 缺失或不是 LlmClient');
  }

  const maxTokens = opts.maxTokens ?? DEFAULT_JUDGE_MAX_TOKENS;
  const prompt = buildJudgePrompt(input);
  const messages: ChatMessage[] = [
    { role: 'system', content: prompt.system },
    { role: 'user', content: prompt.user },
  ];

  const startedAt = Date.now();
  /**
   * 实际发出的 HTTP 请求数（契约 §1.4 / §4.7）。**已知偏差：偏低。**
   *
   * 口径是「每次 `client.complete()` 记 1，malformed 重试再记 1」，即**逻辑调用数**，
   * 不含 `LlmClient` 内部因 5xx/超时/truncated 重试而多发的请求——那些次数在
   * `CompletionResult` 里没有暴露（M1 契约已冻结，无法从返回值读到）。
   *
   * 为什么这个偏差可以接受：`run.ts` 会把各条的 `httpCalls` 求和得到 `Report.calls`，
   * 偏低意味着 500 次上限**晚一点**触发，最坏情况是多花几次调用；反过来若高估，
   * 会在预算还够时提前中止整轮，丢掉本该跑完的样本。两害相权取偏低。
   */
  let httpCalls = 0;
  let raw = '';
  let usage: CompletionUsage | null = null;
  let lastFailure: string | null = null;

  for (let attempt = 0; attempt < MAX_JUDGE_ATTEMPTS; attempt += 1) {
    // 已取消就不再发请求：返回最后一次的失败原因（一次都没发过时记 'cancelled'）。
    if (opts.signal?.aborted === true) {
      return {
        status: 'gateway-error',
        scores: null,
        raw,
        usage: null,
        latencyMs: Date.now() - startedAt,
        failureKind: lastFailure ?? 'cancelled',
        httpCalls,
      };
    }

    httpCalls += 1;
    let result: CompletionResult;
    try {
      // 刻意不传 `temperature`（理由见文件头二）。
      // **也不传 `layerId`**：`input.layer` 只用于选 prompt 模板；一旦塞进 `layerId`，
      // `LlmClient` 会按该层的 `layerMaxTokens` 封顶，而裁判的 `maxTokens` 是显式给的
      // （见 `DEFAULT_JUDGE_MAX_TOKENS` 注释），两者冲突会按错的层封顶。
      const options: CompleteOptions = { messages, maxTokens, jsonMode: true };
      if (opts.signal !== undefined) options.signal = opts.signal;
      result = await client.complete(options);
    } catch (err) {
      // 非 GatewayError 说明客户端实现有 bug（M1 的 complete() 保证所有失败都包装成
      // GatewayError），不当成业务失败吞掉。
      if (!(err instanceof GatewayError)) throw err;
      return {
        status: 'gateway-error',
        scores: null,
        raw,
        usage: null,
        latencyMs: Date.now() - startedAt,
        failureKind: err.kind,
        httpCalls,
      };
    }

    raw = result.text.slice(0, MAX_RAW_CHARS);
    // 重试得到的两次 usage 都算这条样本的成本，合并记录（预算核算按实际消耗）。
    usage = usage === null ? { ...result.usage } : addUsage(usage, result.usage);

    const parsed = parseJudgeOutput(result.text, input.layer);
    if (parsed.ok) {
      return {
        status: 'ok',
        scores: parsed.scores,
        raw,
        usage,
        latencyMs: Date.now() - startedAt,
        failureKind: null,
        httpCalls,
      };
    }
    lastFailure = parsed.failureKind;
  }

  return {
    status: 'malformed',
    scores: null,
    raw,
    usage,
    latencyMs: Date.now() - startedAt,
    failureKind: lastFailure,
    httpCalls,
  };
}
