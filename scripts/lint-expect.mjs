#!/usr/bin/env node
/**
 * `expect` 判据的静态体检（裁定 40 第 2 条的可执行落地）。
 *
 * 为什么需要它：`expect` 是评估器的**判据本身**——`modelOutput` 只决定「这次判得怎么样」，
 * 而 `mustMention` / `mustNotClaim` / `riskHints` 决定「什么算对」。判据写坏了，评估不会报错，
 * 它会一本正经地给出分数：一条 `mustMention` 全由宽词构成的样本，任何跑题的解释都能过；
 * 一条 `mustNotClaim` 恰好是正确表述里必然出现的短语，正确答案会被判违规。
 * 这两类问题在 `--rules-only` 的报告里都显示为「通过」。
 *
 * 所以这不是一次性检查。数据集每改一次（补样本、换词、改 `modelOutput`），判据就变一次，
 * 都必须重跑；写成脚本是为了让它能进 `npm run check` 的口径之外单独跑、也能当 CI 闸用。
 * 同类先例：`scripts/verify-fixtures.mjs`（副本与源漂移）、`scripts/verify-eval-dataset.mjs`。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 六项检查（全部机器可判，不要求人脑判断）
 * ─────────────────────────────────────────────────────────────────────────
 * L1 `mustMention` 自证失败：该样本 `modelOutput` 正文里一个词都没出现。
 *    含义：这条约束对这份输出恒 fail，只能靠「换一份输出」才能过——它证明不了判据有效。
 *    （这里的「正文」是数据集自带的人工录制文本，因为 L1 只问「这份输出与自己的判据是否打架」。）
 * L2 `mustMention` 弱区分度：某个词的**正文命中率 ≥ 90%** 且词长 ≤ 3，且整组每个词都如此。
 *    命中率 = 真实模型输出里含该词的样本数 ÷ 该词被用作 mustMention 的样本数。
 *    **正文 = 真实模型输出（必须显式提供 `--body-source <report.json>`），缺省跳过 L2。**
 *    原因见裁定 50：数据集自带的 `modelOutput` 是标注人照着 `mustMention` 写的，
 *    拿它当分母等于测标注人，命中率虚高。没给 `--body-source` 就整项跳过并打印说明，
 *    **绝不**静默退回 `modelOutput`。
 *    含义：这个词几乎在任何写对了的样本里都会自然出现，所以它没有区分度
 *    （历史样本：`["绘制","屏幕"]`、`["脏区","跳过"]`、`["宏","模板"]`）。
 * L3 `mustMention` 是符号名直译：把 `rangeHint` 按驼峰/下划线切词，逐段查固定中英对照表，
 *    拼出的中文与某条 `mustMention` 互为子串。含义：OR 语义下，模型把函数名翻成中文重说
 *    一遍就能过，根本不用读源码。结果按强度分三档（见下方 `l3Breakdown`）。
 * L4 `mustNotClaim` 自命中：禁述项出现在该样本**自己**的正文里。含义：这条样本的正确输出
 *    被判违规，判据自相矛盾。
 *    **L4-soft**：如果每一次出现的前 6 字符窗口里都有否定词，按 `eval/rules.ts` 的判据
 *    这条 claim 其实**通过**，所以只标 soft（可能是被否定的正确表述），不进退出码。
 * L5 `riskHints` 与 `mustNotClaim` 字面重叠（互为子串）。只说明**字面**重叠，
 *    是否真冲突要人读两句原文判断，故 severity 为 low。
 * L6 字段卫生：`expect.terms` 非空（当前口径应为空数组）、`mustMention` / `mustNotClaim`
 *    里有空字符串、同一样本内 `mustMention` 有重复词、`mustMention` 为空数组
 *    （契约 §1.2 要求至少 1 条）。空字符串会让 `body.includes('') === true` 恒真，
 *    等于把整条约束变成 pass。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 阈值与对照表的来源（改这三个数之前先看这一段）
 * ─────────────────────────────────────────────────────────────────────────
 * 1. **L2 的 90% / 3 字**：两者都是 2026-11-27 指挥官裁定。
 *    原口径是「该词在 mustMention 全表里出现的样本数 ≥ 总数 60%」，实跑后 N=20 门槛是
 *    12 条、而全表最宽的词「合成」只出现 2 次（10%），**物理上不可能触发**，等于这条检查
 *    在真实数据上恒为 0。改成正文命中率后，`["绘制","屏幕"]`、`["脏区","跳过"]`、
 *    `["宏","模板"]` 三组历史线索**在人工录制文本上**都能被抓到（命中率全 100%）。
 *    **裁定 50 修正**：分母必须来自**真实模型输出**，不能用数据集自带的 `modelOutput`。
 *    `modelOutput` 是标注人照着 `mustMention` 写的（裁定 36），拿它算命中率永远接近 100%：
 *    用 `/tmp/eval-dev20-baseline/report.json`（rulesOnly=false、calls=40）实跑，v1.dev 只有
 *    `OnDraw` 的 `["绘制","屏幕"]` 一组是「整组都弱」，**真实 L2 = 1/20**；而拿
 *    `modelOutput` 当正文会报 11/20。三组线索在真实正文下的实测数（脚本每次都打印）：
 *    `[绘制,屏幕]` 1/1、1/1；`[脏区,跳过]` 1/2、1/2；`[宏,模板]` 0/2、1/1。
 *    也就是说除 `绘制/屏幕` 外，别的组都够不着 90%——词表的问题方向是「**太严**」
 *    （真实解释几乎不用这些词，OR 下的 mustMention 会整组 fail），不是「太宽」。
 *    另：`rulesOnly: true` 的报告（`eval/run.ts:862-904` 把 `sample.modelOutput` 原样抄进
 *    `modelOutputRaw`，`calls=0`）同样不能当 `--body-source`，脚本会直接拒绝（exit 2），
 *    否则等于换个文件名绕回同一个坑。
 *    **已知局限**：分母是「这个词被用作 mustMention 的样本数」，当前数据里绝大多数词
 *    分母为 1（只在一条样本里出现），1/1 = 100% 自然过线。所以这条判据只有在**同一个词
 *    被多条样本复用**时才有区分力；分母为 1 的命中属于「证据不足的 weak」，
 *    输出里会带上 `den` 让人一眼看出。这是判据的固有性质，不是实现错误。
 * 2. **L3 的对照表**：固定的中英词表（见下方 `GLOSSARY`），只覆盖 OpenHarmony 渲染栈常见
 *    动词/名词，**不读 `mustMention`**，因此判定是非循环的（不是拿答案验答案）。
 *    校准基准是裁定 40 的 C4 实验：同一份 `eval/sets/v1.dev.jsonl`，符号名机械直译应过
 *    8/20。**交付版查出 11/20（exact 8 + contains 3），历史脚本 8/20，两者不一致是
 *    已知且有意的**，原因有两层，都不是 bug：
 *    a. 历史脚本 `tmp/m2-dataset/or_probe2.py` 的对照表是**大小写敏感**的（键写成
 *       `Draw`/`Dirty`，只匹配驼峰段），因此 `CHECK_FALSE_RETURN` / `DECLARE_TEMPLATE_OVERLOAD`
 *       这类全大写宏名一段都查不到、退化成原始标识符，漏掉 2 条。这两条与
 *       `OnDraw → 绘制` 属于**同一种形态**（mustMention 的词就是符号名里某段的直译）。
 *       只把查表改成大小写不敏感（不动词表）= 10/20。
 *    b. 再按裁定补词（`BC→字节码`、`Drawable→可绘制`、`Processor→处理器`、`Uifirst`、
 *       `Leash` 等；补词记录见 `GLOSSARY` 的注释）= 11/20，多出的 `FRAMEWORK_BC_BUFFER`
 *       （`BC` 译作「字节码」，mustMention 恰好是 `["字节码","数组"]`）也是同一形态。
 *       补词只增加命中、不会减少；若将来出现「补词后条数下降」，那是 bug。
 *    要严格复现历史的 8/20，把 `glossSegments` 里的 `segment.toLowerCase()` 换回 `segment`
 *    并去掉补的词即可。
 *    另有 3 条（CreateVirtualScreen / DealWithSelfDrawingNodeBuffer /
 *    OH_Drawing_TextHighContrast）属 `contains` 档：gloss 长串包含 mustMention 词，
 *    但不等于任何单段的直译 —— 这正是 `l3Breakdown` 要区分的东西。
 * 3. **L3 的子串方向**：用「整条符号名拼出的中文 gloss」与每条 `mustMention` 互为子串，
 *    **不按单个词素**判。按词素判会把 `RenderFrame`（渲染帧）里的「帧」判成命中
 *    `["一帧"]`、把 `SetDisplayHasSecSurface`（设置显示器有安全画面）里的「安全」判成命中
 *    `["安全图层"]`——这两条都不是「把符号名翻译一遍」，属误报。实测逐词素判在 v1.dev 上
 *    会多报 1 条、在 dev-adds-30 上多报 1 条。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 口径细节（与 `eval/rules.ts` 对齐的地方，以及故意不对齐的地方）
 * ─────────────────────────────────────────────────────────────────────────
 * - **正文**取报告里 `samples[].modelOutputRaw` 解析后的所有字符串叶子拼接（解析方式同下）。
 *   `modelOutputRaw` 是一段原始 JSON 文本（`{"what":…,"why":…,"terms":[]}`），按原文子串匹配
 *   会把字段名 `what`/`why` 也算进去，所以先 `JSON.parse` 再展开。解析失败时退回原文——此时
 *   结论会偏宽松，但脚本不因此崩掉（评估器那边会判 `bad-json`，那是另一项检查）。
 *   L1/L4 因为只判「与自己的判据是否打架」，仍用数据集自带的 `modelOutput`，人工行会注明来源。
 * - **`terms` 不算正文**：`eval/rules.ts:66` 明确「`terms` 数组不是正文，本函数只看 `fields`」。
 *   派工单写的是「所有字符串叶子」，但把 `terms` 算进去会出现「术语表里写了这个词 → L1 假通过」
 *   的自证漏洞，故展开时跳过顶层 `terms` 键。当前 50 条样本的 `terms` 全为空，两种口径结果相同。
 * - **OR 语义**：L3 只报「命中任意一条」。OR 下 `hits.length > 0` 即通过，所以**每一条**直译词
 *   都是独立的问题，而不是要等整组都坏。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * L3 的三档强度（`--json` 的顶层 `l3Breakdown`）
 * ─────────────────────────────────────────────────────────────────────────
 * | 档 | 判据 | 含义 |
 * |---|---|---|
 * | `exact`    | 某条 `mustMention` **等于**符号名里某一段的直译 | 最强证据：这个词就是名字里那个英文词 |
 * | `contains` | 长串子串命中（gloss 含词 或 词含 gloss），但不是单段相等 | 弱一些：可能只是长串碰巧包含 |
 * | `missed`   | 符号名有可译段，但没有任何 `mustMention` 与之相关 | 说明这里**没有**直译漏洞 |
 *
 * `exact + contains` 即 L3 的问题条数（人读输出里每条会标出自己属于哪一档）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 用法与退出码
 * ─────────────────────────────────────────────────────────────────────────
 *   node scripts/lint-expect.mjs                         # 默认 eval/sets/v1.dev.jsonl（L2 跳过）
 *   node scripts/lint-expect.mjs eval/sets/v1.dev.jsonl tmp/m2-dataset/dev-adds-30.jsonl
 *   node scripts/lint-expect.mjs --body-source eval/runs/<批次>/report.json <file…>
 *                                                        # 用真实模型输出跑 L2（必须 rulesOnly=false）
 *   node scripts/lint-expect.mjs --json <file…>          # 结构化结果到 stdout，不打印人读行
 *   node scripts/lint-expect.mjs --no-fail <file…>       # 有问题也 exit 0（CI 里先观察用）
 *
 * exit 0 = 无问题；exit 1 = 有问题（`--no-fail` 时恒 0）；exit 2 = 参数/读取/解析错误。
 * 只读：不修改任何 jsonl / json。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// `.mjs` 直接 import `.ts`：Node 22 原生类型剥离（见 scripts/verify-eval-dataset.mjs 文件头）。
// 否定词表**只从 rules.ts 取，不另抄一份**——L4-soft 的意义是「按评估器的口径这次不算违规」，
// 抄一份表就等于自造口径，两份一漂移，L4 与 L4-soft 的界线就和实际判分对不上了。
import { MUST_NOT_CLAIM_NEGATIONS } from '../eval/rules.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_DATASET = path.join('eval', 'sets', 'v1.dev.jsonl');
const LOG = '[lint-expect]';

/** 参数/IO 错误专用：与「有问题」区分开（exit 2 而不是 1）。 */
class LintError extends Error {}

/** L2：判「宽词」的词长上限（汉字/ASCII 字符数，按码点计）。来源见文件头第二节。 */
const L2_MAX_WORD_CHARS = 3;
/** L2：判「宽词」的正文命中率下限（分子/分母的语义见文件头第二节）。 */
const L2_MIN_BODY_HIT_RATE = 0.9;
/**
 * L2 的历史线索组：裁定点名要求逐个打印这几组的正文命中率，无论是否被抓到。
 * 抓不到时要能看到数字，才能判断是「数据里没有这组词」还是「判据没生效」。
 */
const L2_CLUE_GROUPS = [
  ['绘制', '屏幕'],
  ['脏区', '跳过'],
  ['宏', '模板'],
];

/**
 * L4-soft 的回看窗口（字符数）。与 `eval/rules.ts` 的 `MUST_NOT_CLAIM_LOOKBEHIND_CHARS`（6）
 * 保持一致；该常量没导出，故在此重新声明并注明同源。改一处必须改另一处。
 */
const L4_NEGATION_LOOKBEHIND_CHARS = 6;

/**
 * L3 的固定中英对照表：`[英文词素, 中文释义]`。
 * 键**大小写不敏感**（查表时统一转小写），因此 `Dirty` 与 `DIRTY` 都能命中。
 * 覆盖范围以裁定 40 列出的常用词为底，再补 OpenHarmony 渲染栈高频词；
 * 加词前先跑一遍两份数据集，确认没有把「非直译」的样本误报成 L3。
 *
 * @type {ReadonlyArray<readonly [string, string]>}
 */
const GLOSSARY = [
  // 动作
  ['Draw', '绘制'], ['Render', '渲染'], ['Animate', '动画'], ['Animation', '动画'],
  ['Skip', '跳过'], ['Sync', '同步'], ['Merge', '合并'], ['Remove', '移除'],
  ['Removed', '移除'], ['Clear', '清理'], ['Calculate', '计算'], ['Create', '创建'],
  ['Process', '处理'], ['Deal', '处理'], ['Prepare', '准备'],
  ['Collect', '收集'], ['Classify', '分类'], ['Check', '检查'], ['Commit', '提交'],
  ['Force', '强制'], ['Refresh', '刷新'], ['Update', '更新'], ['Set', '设置'],
  ['Get', '获取'], ['Declare', '声明'], ['Recv', '接收'], ['Request', '请求'],
  ['Return', '返回'], ['Unmarshal', '反序列化'], ['Direct', '直出'], ['Composition', '合成'],
  ['Pause', '暂停'], ['Notify', '通知'], ['Register', '注册'], ['Init', '初始化'],
  // 名词
  ['Frame', '帧'], ['Screen', '屏幕'], ['Command', '命令'], ['Parcel', '数据包'],
  ['Node', '节点'], ['Region', '区域'], ['Manager', '管理器'], ['Buffer', '缓冲'],
  ['Dirty', '脏区'], ['Virtual', '虚拟'], ['Contrast', '对比度'], ['Cache', '缓存'],
  ['Cached', '缓存'], ['Filter', '滤镜'], ['Type', '类型'], ['Flag', '标志'],
  ['Text', '文本'], ['Template', '模板'], ['Time', '时间'], ['Stamp', '戳'],
  ['Surface', '画面'], ['Display', '显示器'], ['Hardware', '硬件'], ['Composer', '合成器'],
  ['Transaction', '事务'], ['Data', '数据'], ['Count', '计数'], ['Watermark', '水印'],
  ['Slot', '槽位'], ['Thread', '线程'], ['Remote', '远端'],
  ['Visible', '可见'], ['Window', '窗口'], ['Logic', '逻辑'],
  ['Sec', '安全'], ['Blur', '模糊'], ['Perf', '性能'], ['Rate', '率'],
  ['Spinlock', '自旋锁'], ['Lock', '锁'], ['Pointer', '指针'], ['Framework', '框架'],
  ['Byte', '字节'], ['Density', '密度'], ['Font', '字体'], ['Collection', '集合'],
  ['Common', '公共'], ['Def', '定义'], ['False', '为假'], ['High', '高'],
  ['Overload', '重载'], ['Without', '无'], ['Main', '主'], ['Client', '客户端'],
  ['Connection', '连接'], ['Stub', '桩'], ['Interface', '接口'], ['Code', '码'],
  ['Uni', '统一'], ['Self', '自'], ['Drawing', '绘制'], ['Child', '子节点'],
  ['Tree', '树'], ['Post', '后'], ['Sub', '子'], ['Auto', '自动'],
  ['Drawable', '可绘制'], ['Processor', '处理器'], ['Skipped', '被跳过'],
  ['Connected', '已连接'], ['Info', '信息'], ['Uifirst', 'UI优先'], ['Leash', '牵引'],
  ['BC', '字节码'], ['AIHDR', '智能高动态'],
  // 连接词/功能词（翻成中文后能拼出完整 gloss，单独不构成问题词）
  ['With', '和'], ['Is', '是'], ['Has', '有'], ['Or', '或'], ['If', '若'], ['By', '按'],
  ['In', '在'], ['Do', '做'], ['Need', '需要'], ['Needed', '所需'],
  // 命名空间前缀 / 平台缩写：显式映射为空串，表示「已识别、有意不翻」。
  // 这样 `RS`、`OH`、`SCB`、`On` 不会落进「表外词」的统计里，L3 的覆盖率报告才准。
  ['RS', ''], ['OH', ''], ['SCB', ''], ['On', ''], ['DV', ''], ['X', ''],
  ['JS', 'JS'], ['For', ''], ['Of', ''], ['The', ''], ['g', ''],
];

/** 小写英文词素 → 中文释义。同名键以后出现的为准（表内无重复键，加词时注意）。 */
const GLOSSARY_MAP = new Map(GLOSSARY.map(([en, zh]) => [en.toLowerCase(), zh]));

/**
 * 一条样本里本脚本关心的字段。`expect` 的形状与 `eval/run.ts` 的 `parseSample` 一致，
 * 但这里不强求合法——不合法的字段进 L6，而不是让脚本崩掉。
 *
 * @typedef {object} LintSample
 * @property {string} id 样本 id（打印用；缺失时用「第 N 行」兜底）
 * @property {string} rangeHint 符号名，L3 的输入
 * @property {string} body modelOutput 解析后的正文（字符串叶子拼接）
 * @property {string[]} mustMention
 * @property {string[]} mustNotClaim
 * @property {string[]} riskHints
 * @property {string[]} termsIssues L6 里与 terms 相关的说明（由读取阶段收集）
 * @property {string[]} shapeIssues 结构层面就没法做 L1/L4 的说明
 */

/** 一条问题。`code` 是 L1…L6 或 `L4-soft`，`sampleId` 指回样本。 */
/**
 * @typedef {object} Finding
 * @property {string} code
 * @property {string} sampleId
 * @property {string} message
 * @property {Record<string, unknown>} data
 */

/** 一个数据集的体检结果。 */
/**
 * @typedef {object} FileResult
 * @property {string} file 绝对路径
 * @property {number} sampleCount
 * @property {Finding[]} findings
 * @property {Record<string, number>} counts 每个 code 的条数（无问题的 code 也在，值为 0；`L4-soft` 记为 `L4_soft`）
 * @property {{ skipped: boolean, bodySource: string | null, total: number, realBodySamples: number, unmatchedSamples: number, minHitRate: number, maxDen: number, reusedWords: Array<{ word: string, den: number, num: number, hitRate: number }>, clueGroups: Array<{ group: string[], words: Array<{ word: string, den: number, num: number, hitRate: number }>, present: boolean }> }} l2 诊断
 * @property {{ exact: number, contains: number, missed: number }} l3Breakdown L3 三档计数
 */

/**
 * 按码点数长度（汉字 1、ASCII 1、emoji 1；不用 `String.length`，它数 UTF-16 码元）。
 *
 * @param {string} text
 * @returns {number}
 */
function charLength(text) {
  return Array.from(text).length;
}

/**
 * 把 `modelOutput` 原文解析成正文。
 *
 * 顶层 `terms` 键跳过（见文件头「口径细节」）；其余字符串叶子按出现顺序用 `\n` 拼接。
 * 解析失败时退回原文（此时 L1/L4 会偏宽松，但脚本不崩）。
 *
 * @param {string} raw
 * @returns {string}
 */
function modelOutputBody(raw) {
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw;
  }
  /** @type {string[]} */
  const leaves = [];
  /**
   * @param {unknown} value
   * @param {string} key 该值所属的键名（顶层判断 terms 用）
   */
  const walk = (value, key) => {
    if (typeof value === 'string') {
      if (key === 'terms') return;
      leaves.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, key);
      return;
    }
    if (value !== null && typeof value === 'object') {
      for (const [childKey, child] of Object.entries(value)) walk(child, childKey);
    }
  };
  walk(parsed, '');
  return leaves.join('\n');
}

/**
 * 读一个字符串数组字段。非数组返回空数组并把问题记进 `issues`。
 *
 * @param {Record<string, unknown>} expect
 * @param {string} key
 * @param {string[]} issues
 * @returns {string[]}
 */
function readStringArray(expect, key, issues) {
  const value = expect[key];
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    issues.push(`expect.${key} 不是数组（实际 ${value === null ? 'null' : typeof value}）`);
    return [];
  }
  /** @type {string[]} */
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      issues.push(`expect.${key} 里有非字符串元素（${item === null ? 'null' : typeof item}）`);
      continue;
    }
    out.push(item);
  }
  return out;
}

/**
 * 解析一行 JSONL。结构不合法时不抛错：返回一条只带 `shapeIssues` 的样本，由 L6 报出来，
 * 这样一次运行能看全所有问题，而不是碰到第一个坏行就停。
 *
 * @param {string} text
 * @param {string} where 用于说明的位置（文件名:行号）
 * @returns {LintSample}
 */
function parseSampleLine(text, where) {
  /** @type {string[]} */
  const issues = [];
  /** @type {string[]} */
  const termsIssues = [];
  /** @type {Record<string, unknown>} */
  let value;
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('不是一个 JSON 对象');
    }
    value = /** @type {Record<string, unknown>} */ (parsed);
  } catch (cause) {
    return {
      id: where,
      rangeHint: '',
      body: '',
      mustMention: [],
      mustNotClaim: [],
      riskHints: [],
      termsIssues,
      shapeIssues: [`不是合法 JSON 对象：${cause instanceof Error ? cause.message : String(cause)}`],
    };
  }

  const id = typeof value['id'] === 'string' && value['id'] !== '' ? value['id'] : where;
  const rangeHint = typeof value['rangeHint'] === 'string' ? value['rangeHint'] : '';
  const rawOutput = value['modelOutput'];
  if (rawOutput !== undefined && typeof rawOutput !== 'string') {
    issues.push('modelOutput 不是字符串');
  }
  const body = typeof rawOutput === 'string' ? modelOutputBody(rawOutput) : '';
  if (typeof rawOutput !== 'string') {
    issues.push('缺 modelOutput，L1 / L4 无法判定');
  }

  const expectValue = value['expect'];
  if (expectValue === null || typeof expectValue !== 'object' || Array.isArray(expectValue)) {
    issues.push('缺 expect 对象');
    return { id, rangeHint, body, mustMention: [], mustNotClaim: [], riskHints: [], termsIssues, shapeIssues: issues };
  }
  const expect = /** @type {Record<string, unknown>} */ (expectValue);

  // terms：当前口径应为空数组（EvalSample 的 expect 根本没有这个字段，run.ts 的 parseSample
  // 也不透传它），所以只报「存在且非空」，不报「不存在」。
  const terms = expect['terms'];
  if (terms !== undefined) {
    if (!Array.isArray(terms)) {
      termsIssues.push(`expect.terms 不是数组（实际 ${terms === null ? 'null' : typeof terms}）`);
    } else if (terms.length > 0) {
      const rendered = terms.map((t) => (typeof t === 'string' ? t : String(t))).join('、');
      termsIssues.push(`expect.terms 非空（${terms.length} 条：${rendered}），当前口径应为空数组`);
    }
  }

  return {
    id,
    rangeHint,
    body,
    mustMention: readStringArray(expect, 'mustMention', issues),
    mustNotClaim: readStringArray(expect, 'mustNotClaim', issues),
    riskHints: readStringArray(expect, 'riskHints', issues),
    termsIssues,
    shapeIssues: issues,
  };
}

/**
 * 切符号名：驼峰、下划线、数字边界。`FRAMEWORK_BC_BUFFER` → Framework/BC/Buffer，
 * `OH_Drawing_TextHighContrast` → OH/Drawing/Text/High/Contrast。
 *
 * @param {string} name
 * @returns {string[]}
 */
function splitIdentifier(name) {
  return name.match(/[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|[0-9]+/g) ?? [];
}

/**
 * 把符号名逐段翻成中文，返回**每一段各自**的 gloss（已丢掉空串段与表外段）。
 *
 * 返回数组而不是拼好的串，是因为 L3 要区分两种强度：
 * - `mustMention` 的某个词**等于其中一段** → `exact`（符号名里真有一个词就译成它）；
 * - 只有拼接后的长串包含它 → `contains`（可能是碰巧）。
 *
 * 表外段（`RS`、`OH`、`BC`、`JS` 这类命名空间前缀/缩写）直接跳过——它们不影响
 * 「这个词是不是符号名直译」的判断，若因此清空整条 gloss 反而会漏报 `RSCommand`。
 *
 * @param {string} name
 * @returns {string[]}
 */
function glossSegments(name) {
  /** @type {string[]} */
  const out = [];
  for (const segment of splitIdentifier(name)) {
    const zh = GLOSSARY_MAP.get(segment.toLowerCase());
    if (zh !== undefined && zh !== '') out.push(zh);
  }
  return out;
}

/**
 * L1：`mustMention` 一个词都没出现在自己的正文里。
 *
 * @param {LintSample} sample
 * @returns {Finding | null}
 */
function checkL1(sample) {
  const words = sample.mustMention.filter((word) => word !== '');
  if (words.length === 0) return null;
  const hits = words.filter((word) => sample.body.includes(word));
  if (hits.length > 0) return null;
  return {
    code: 'L1',
    sampleId: sample.id,
    message:
      `mustMention ${JSON.stringify(words)} 一个都没出现在该样本自己的正文里` +
      '（这条约束对这份输出恒 fail，只能靠换输出才过）',
    data: { words, bodyLength: charLength(sample.body) },
  };
}

/**
 * L2：整组 `mustMention` 都是「短且正文命中率极高」的宽词。
 *
 * 口径（2026-11-27 指挥官裁定，见文件头第二节第 1 条）：
 * - 分母 = 本数据集里**把这个词写进 mustMention** 的样本数；
 * - 分子 = 其中该词也出现在**该样本自己 modelOutput 正文**里的样本数；
 * - `hitRate = 分子 / 分母`；`hitRate ≥ 0.9` 且词长 ≤ 3 判该词 weak；
 * - **整组每个词都 weak** 才报这条样本（`mustMention` 是 OR 语义，只要有一个强词就还有约束力）。
 *
 * @param {LintSample} sample
 * @param {Map<string, { den: number, num: number }>} bodyHitRate 词 → 命中率统计（整份数据集共用）
 * @returns {Finding | null}
 */
function checkL2(sample, bodyHitRate) {
  const words = sample.mustMention.filter((word) => word !== '');
  if (words.length === 0) return null;
  const stats = words.map((word) => {
    const entry = bodyHitRate.get(word);
    const den = entry === undefined ? 0 : entry.den;
    const num = entry === undefined ? 0 : entry.num;
    const hitRate = den === 0 ? 0 : num / den;
    return {
      word,
      chars: charLength(word),
      den,
      num,
      hitRate,
      weak: charLength(word) <= L2_MAX_WORD_CHARS && hitRate >= L2_MIN_BODY_HIT_RATE,
    };
  });
  if (!stats.every((s) => s.weak)) return null;
  const rendered = stats
    .map((s) => `「${s.word}」${s.chars} 字、正文命中 ${s.num}/${s.den}（${(s.hitRate * 100).toFixed(0)}%）`)
    .join('；');
  return {
    code: 'L2',
    sampleId: sample.id,
    message:
      `整组 mustMention 都是宽词（${rendered}）：` +
      '这些词在任何写对了的样本里都会自然出现，没有区分度',
    data: { words: stats, minHitRate: L2_MIN_BODY_HIT_RATE },
  };
}

/**
 * L3：`mustMention` 是符号名的中文直译。
 *
 * 判定用**整条符号名拼出的 gloss**与每条词互为子串（理由见文件头第二节第 3 点）；
 * 再按「是否等于某一段的直译」把命中分成 `exact` / `contains` 两档（见 `glossSegments`）。
 *
 * @param {LintSample} sample
 * @returns {Finding | null}
 */
function checkL3(sample) {
  if (sample.rangeHint === '') return null;
  const segments = glossSegments(sample.rangeHint);
  if (segments.length === 0) return null;
  const gloss = segments.join('');
  const words = sample.mustMention.filter((word) => word !== '');
  /** 单段相等：最强证据。 */
  const exact = words.filter((word) => segments.includes(word));
  /** 长串子串命中：弱一些。排除掉已计入 exact 的词，两档不重叠。 */
  const contains = words.filter(
    (word) => !exact.includes(word) && (gloss.includes(word) || word.includes(gloss)),
  );
  if (exact.length === 0 && contains.length === 0) return null;

  const parts = [];
  if (exact.length > 0) parts.push(`exact ${JSON.stringify(exact)}`);
  if (contains.length > 0) parts.push(`contains ${JSON.stringify(contains)}`);
  return {
    code: 'L3',
    sampleId: sample.id,
    message:
      `mustMention 是符号名的直译（${sample.rangeHint} → 「${gloss}」；${parts.join('、')}）：` +
      '模型把名字翻成中文重说一遍即可通过 OR，无需读源码',
    data: { rangeHint: sample.rangeHint, gloss, segments, exact, contains },
  };
}

/**
 * L4：`mustNotClaim` 出现在自己的正文里，分 hard / soft 两档。
 *
 * 按 `eval/rules.ts` 的判定口径（`checkMustNotClaim`）判：一条 claim 的某次出现，若前
 * `L4_NEGATION_LOOKBEHIND_CHARS` 个字符内出现任一 `MUST_NOT_CLAIM_NEGATIONS` 词，这次
 * 出现按「被否定的正确表述」计、**不算命中**；只有还剩一次没被否定的出现，才算 hard 命中。
 *
 * - 全部出现都被否定 → 产出 `L4-soft`（不进退出码，因为评估器那边实际是通过的）；
 * - 至少一次出现没被否定 → 产出 `L4`（hard，与评估器同口径，进退出码）。
 *
 * @param {LintSample} sample
 * @returns {Finding[]}
 */
function checkL4(sample) {
  /** @type {Array<{ claim: string, total: number, negated: number, contexts: string[] }>} */
  const hard = [];
  /** @type {Array<{ claim: string, total: number, contexts: string[] }>} */
  const soft = [];

  const chars = Array.from(sample.body);
  for (const claim of sample.mustNotClaim) {
    if (claim === '') continue;
    const claimChars = Array.from(claim);
    /** @type {Array<{ index: number, negations: string[] }>} */
    const occurrences = [];
    for (let start = 0; start + claimChars.length <= chars.length; start += 1) {
      let matched = true;
      for (let offset = 0; offset < claimChars.length; offset += 1) {
        if (chars[start + offset] !== claimChars[offset]) {
          matched = false;
          break;
        }
      }
      if (!matched) continue;
      // 回看窗口：位置 < 6 时从正文开头起，所以窗口自然不足 6 个字符（与 rules.ts 一致）。
      const windowStart = Math.max(0, start - L4_NEGATION_LOOKBEHIND_CHARS);
      const windowText = chars.slice(windowStart, start).join('');
      const negations = MUST_NOT_CLAIM_NEGATIONS.filter((word) => windowText.includes(word));
      occurrences.push({ index: start, negations });
    }
    if (occurrences.length === 0) continue;

    const asserted = occurrences.filter((item) => item.negations.length === 0);
    /** 取每处出现的前后各 10 字符，供人一眼复核。空上下文没有信息量，故只对人类可见的档带。 */
    const contexts = occurrences.map((item) => {
      const from = Math.max(0, item.index - 10);
      const to = Math.min(chars.length, item.index + claimChars.length + 10);
      return `${from > 0 ? '…' : ''}${chars.slice(from, to).join('').replace(/\s+/g, ' ')}${to < chars.length ? '…' : ''}`;
    });

    if (asserted.length > 0) hard.push({ claim, total: occurrences.length, negated: 0, contexts });
    else soft.push({ claim, total: occurrences.length, contexts });
  }

  /** @type {Finding[]} */
  const findings = [];
  if (hard.length > 0) {
    const rendered = hard.map((h) => `「${h.claim}」（${h.total} 处出现，含未被否定的）`).join('、');
    findings.push({
      code: 'L4',
      sampleId: sample.id,
      message: `mustNotClaim ${rendered} 出现在该样本自己的正文里（这份输出被自己的判据判违规，判据自相矛盾）`,
      data: { hits: hard },
    });
  }
  if (soft.length > 0) {
    const rendered = soft
      .map((s) => `「${s.claim}」（${s.total} 处出现全部被否定）`)
      .join('、');
    findings.push({
      code: 'L4-soft',
      sampleId: sample.id,
      message:
        `mustNotClaim ${rendered} 出现在正文里，但前后 6 字符内有否定词` +
        '（评估器按 rules.ts 的否定检测会放行；这里只提示可能是被否定的正确表述，不计入退出码）',
      data: { hits: soft },
    });
  }
  return findings;
}

/**
 * L5：`riskHints` 与 `mustNotClaim` 字面重叠（互为子串）。
 *
 * **只说明字面重叠，不判定是否真冲突**——`riskHints` 是给人/裁判看的提示语，
 * 「带返回值的是同文件下面的 XXX」里的「带返回值」与禁述项「带返回值」字面相同，
 * 但语义相反。这类要看原文才能定，所以措辞写「需人工判断」、severity 记 `low`。
 *
 * 不设最短长度门槛：长度 4 的「带返回值」恰好是 `CHECK_FALSE_RETURN` 那条样本的真实重叠。
 *
 * @param {LintSample} sample
 * @returns {Finding | null}
 */
function checkL5(sample) {
  /** @type {Array<{ hint: string, claim: string }>} */
  const pairs = [];
  for (const hint of sample.riskHints) {
    if (hint === '') continue;
    for (const claim of sample.mustNotClaim) {
      if (claim === '') continue;
      if (hint === claim || hint.includes(claim) || claim.includes(hint)) {
        pairs.push({ hint, claim });
      }
    }
  }
  if (pairs.length === 0) return null;
  const rendered = pairs
    .map((p) => `riskHints「${p.hint}」↔ mustNotClaim「${p.claim}」`)
    .join('；');
  return {
    code: 'L5',
    sampleId: sample.id,
    message: `${rendered} 字面重叠，需人工判断是否真冲突`,
    data: { severity: 'low', pairs },
  };
}

/**
 * L6：字段卫生。
 *
 * @param {LintSample} sample
 * @returns {Finding | null}
 */
function checkL6(sample) {
  /** @type {string[]} */
  const issues = [...sample.shapeIssues, ...sample.termsIssues];
  if (sample.mustMention.length === 0 && sample.shapeIssues.length === 0) {
    issues.push('mustMention 为空数组（契约 §1.2 要求至少 1 条，否则这条样本没有可判定的期望）');
  }
  const emptyWords = [];
  if (sample.mustMention.some((word) => word === '')) emptyWords.push('mustMention');
  if (sample.mustNotClaim.some((word) => word === '')) emptyWords.push('mustNotClaim');
  if (emptyWords.length > 0) {
    // rules.ts 的 `body.includes('')` 恒为 true，空串等于把整条约束变成恒 pass（mustMention）
    // 或恒 fail（mustNotClaim）。
    issues.push(`${emptyWords.join(' / ')} 里有空字符串（body.includes('') 恒真，判定被短路）`);
  }
  /** @type {Map<string, number>} */
  const seen = new Map();
  for (const word of sample.mustMention) {
    seen.set(word, (seen.get(word) ?? 0) + 1);
  }
  const duplicates = [...seen.entries()].filter(([, count]) => count > 1).map(([word]) => word);
  if (duplicates.length > 0) {
    issues.push(`mustMention 有重复词：${JSON.stringify(duplicates)}`);
  }
  if (issues.length === 0) return null;
  return {
    code: 'L6',
    sampleId: sample.id,
    message: issues.join('；'),
    data: { issues },
  };
}

/**
 * 读一份真实基线报告（`eval/runs/` 下各批次的 `report.json`），返回 `sampleId → 真实模型输出正文`。
 *
 * 为什么必须有它：数据集自带的 `modelOutput` 是**人工录制文本**——标注人写它的时候是照着
 * `mustMention` 写的（裁定 36 / 裁定 50）。拿它当 L2 的「正文」，测的是标注人的写法，
 * 不是模型的写法：`v1.dev` 里 RSProcessor 的 `modelOutput` 含「纯虚」，而网关真调出来的
 * `modelOutputRaw` 是「它代表服务端一次上屏处理…」，根本不含。所以 L2 的「正文」必须来自
 * 真实报告，且**必须显式提供**；不给就跳过 L2，绝不静默退回人工文本。
 *
 * 对齐方式：按 `sampleId` 对；同时用报告里的 `dataset.sha256` 与数据集的 sha256 比对，
 * 不一致只是警告（报告可能是旧数据集跑的），不阻断——真正决定能不能用某条样本的，
 * 是那条样本在 `samples[]` 里有没有非空的 `modelOutputRaw`。
 *
 * @param {string} file absolute path
 * @returns {{ file: string, sha256: string, datasetPath: string | null, bodies: Map<string, string>, rawBytes: number }}
 */
function loadBodySource(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (cause) {
    throw new LintError(`读取 --body-source ${file} 失败：${cause instanceof Error ? cause.message : String(cause)}`);
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    throw new LintError(`--body-source ${file} 不是合法 JSON：${cause instanceof Error ? cause.message : String(cause)}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new LintError(`--body-source ${file} 顶层不是对象（应为 eval 报告）`);
  }
  const report = /** @type {Record<string, unknown>} */ (parsed);

  // `rulesOnly: true` 的报告（eval/run.ts:862-904）把样本自带的 `modelOutput` 原样抄进
  // `modelOutputRaw`，压根没调模型。拿它当 --body-source 会绕回裁定 50 那个坑：
  // 分母又变成人工录制文本，命中率虚高，测的还是标注人。直接拒绝，让人去跑一次真调用。
  const configValue = report['config'];
  if (configValue !== null && typeof configValue === 'object' && !Array.isArray(configValue)) {
    const config = /** @type {Record<string, unknown>} */ (configValue);
    if (config['rulesOnly'] === true) {
      throw new LintError(
        `--body-source ${file} 是 rulesOnly 报告（calls=0，modelOutputRaw 抄的是数据集自带 modelOutput，` +
          '不是模型输出）。裁定 50 要求真实模型输出；请用真正调了网关的报告（rulesOnly=false 且 calls>0）。',
      );
    }
  }

  const samplesValue = report['samples'];
  if (!Array.isArray(samplesValue)) {
    throw new LintError(`--body-source ${file} 缺 samples[]（不是 eval 报告？）`);
  }

  /** @type {Map<string, string>} */
  const bodies = new Map();
  let missing = 0;
  for (const item of samplesValue) {
    if (item === null || typeof item !== 'object') continue;
    const entry = /** @type {Record<string, unknown>} */ (item);
    const sampleId = entry['sampleId'];
    const raw = entry['modelOutputRaw'];
    if (typeof sampleId !== 'string' || sampleId === '') continue;
    // 空 raw 的样本（网关失败、没拿到输出）不能进分母：它没有正文，拿它算「没命中」
    // 会把「调用失败」记成「词表太宽」，两种问题的修法完全不同。
    if (typeof raw !== 'string' || raw.trim() === '') {
      missing += 1;
      continue;
    }
    bodies.set(sampleId, modelOutputBody(raw));
  }

  /** 报告里 `dataset` 字段（记录它当时跑的是哪份数据集、sha256 是多少）。 */
  const datasetValue = report['dataset'];
  let datasetPath = null;
  let sha256 = '';
  if (datasetValue !== null && typeof datasetValue === 'object' && !Array.isArray(datasetValue)) {
    const ds = /** @type {Record<string, unknown>} */ (datasetValue);
    if (typeof ds['path'] === 'string') datasetPath = ds['path'];
    if (typeof ds['sha256'] === 'string') sha256 = ds['sha256'];
  }

  return { file, sha256, datasetPath, bodies, rawBytes: Buffer.byteLength(text) };
}

/**
 * 体检一个数据集文件。
 *
 * `bodySource` 为 `null` 时 L2 **跳过**（裁定 50：数据集自带 `modelOutput` 是人工文本，
 * 不能当 L2 的正文）。L1/L4 仍用 `modelOutput`——它们只判「这份输出与自己的判据是否打架」，
 * 用哪份输出都成立，只是要注明来源。
 *
 * @param {string} file absolute path
 * @param {ReturnType<typeof loadBodySource> | null} bodySource 真实模型输出（null = 跳过 L2）
 * @returns {FileResult}
 */
function lintFile(file, bodySource) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (cause) {
    throw new LintError(`读取 ${file} 失败：${cause instanceof Error ? cause.message : String(cause)}`);
  }

  /** @type {LintSample[]} */
  const samples = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined || line.trim() === '') continue;
    samples.push(parseSampleLine(line, `${path.basename(file)}:${i + 1}`));
  }

  // L2 的「正文」只能来自真实模型输出（裁定 50）：`sample.body` 是人工录制文本，
  // 标注人照着 mustMention 写的，拿它算命中率测的是标注人而不是模型。
  // 只统计「在 bodySource 里有真实输出」的样本；没有真实输出的样本不进分母——
  // 否则「调用失败」会被记成「词没被提及」，两种问题的修法完全不同。
  /** @type {Map<string, { den: number, num: number }>} */
  const bodyHitRate = new Map();
  let realBodySamples = 0;
  let unmatchedSamples = 0;
  if (bodySource !== null) {
    for (const sample of samples) {
      const realBody = bodySource.bodies.get(sample.id);
      if (realBody === undefined) {
        unmatchedSamples += 1;
        continue;
      }
      realBodySamples += 1;
      for (const word of new Set(sample.mustMention)) {
        if (word === '') continue;
        const entry = bodyHitRate.get(word) ?? { den: 0, num: 0 };
        entry.den += 1;
        if (realBody.includes(word)) entry.num += 1;
        bodyHitRate.set(word, entry);
      }
    }
  }

  /** @type {Finding[]} */
  const findings = [];
  let l3Exact = 0;
  let l3Contains = 0;
  let l3Missed = 0;
  for (const sample of samples) {
    // L4 一次可能产出两条（hard + soft），其余各返回一条或 null。
    for (const finding of [
      checkL1(sample),
      // L2 保持 null（跳过）除非提供了真实输出；绝不退回人工文本。
      bodySource === null ? null : checkL2(sample, bodyHitRate),
      checkL3(sample),
      ...checkL4(sample),
      checkL5(sample),
      checkL6(sample),
    ]) {
      if (finding !== null) findings.push(finding);
    }

    // L3 三档计数：missed 是「符号名可译但 mustMention 没蹭上」的样本数，用来证明这里没漏洞。
    const segments = glossSegments(sample.rangeHint);
    if (segments.length > 0) {
      const gloss = segments.join('');
      const words = sample.mustMention.filter((word) => word !== '');
      const exact = words.filter((word) => segments.includes(word));
      const contains = words.filter(
        (word) => !exact.includes(word) && (gloss.includes(word) || word.includes(gloss)),
      );
      if (exact.length > 0) l3Exact += 1;
      else if (contains.length > 0) l3Contains += 1;
      else l3Missed += 1;
    }
  }

  /** @type {Record<string, number>} */
  const counts = { L1: 0, L2: 0, L3: 0, L4: 0, 'L4-soft': 0, L5: 0, L6: 0 };
  for (const finding of findings) {
    counts[finding.code] = (counts[finding.code] ?? 0) + 1;
  }

  // L2 口径的诊断行：分母最高的几个词，让人判断当前数据里这条判据有没有区分力。
  /** @type {Array<{ word: string, den: number, num: number, hitRate: number }>} */
  const l2Words = [...bodyHitRate.entries()]
    .map(([word, entry]) => ({
      word,
      den: entry.den,
      num: entry.num,
      hitRate: entry.den === 0 ? 0 : entry.num / entry.den,
    }))
    .sort((a, b) => b.den - a.den || a.word.localeCompare(b.word));
  const maxDen = l2Words.length > 0 ? l2Words[0]?.den ?? 0 : 0;

  // 裁定点名的三组历史线索：每组打印组内每个词的 num/den，或「该词在本数据集未出现」。
  // 不按「组」判，只报数：组内可能只有部分词出现在这份数据里。
  /** @type {Array<{ group: string[], words: Array<{ word: string, den: number, num: number, hitRate: number }>, present: boolean }>} */
  const clueGroups = L2_CLUE_GROUPS.map((group) => {
    const words = group.map((word) => {
      const entry = bodyHitRate.get(word);
      return {
        word,
        den: entry === undefined ? 0 : entry.den,
        num: entry === undefined ? 0 : entry.num,
        hitRate: entry === undefined || entry.den === 0 ? 0 : entry.num / entry.den,
      };
    });
    return { group, words, present: words.some((entry) => entry.den > 0) };
  });

  return {
    file,
    sampleCount: samples.length,
    findings,
    counts,
    l2: {
      skipped: bodySource === null,
      bodySource: bodySource === null ? null : bodySource.file,
      total: samples.length,
      realBodySamples,
      unmatchedSamples,
      minHitRate: L2_MIN_BODY_HIT_RATE,
      maxDen,
      reusedWords: l2Words.filter((entry) => entry.den > 1),
      clueGroups,
    },
    l3Breakdown: { exact: l3Exact, contains: l3Contains, missed: l3Missed },
  };
}

/**
 * `L1 x 条 / L2 y 条 / …` 的固定顺序摘要。
 * `L4-soft` 不在里面：它不进退出码，单独用 `problems` 之外的 `problemsSoft` 报。
 *
 * @param {Record<string, number>} counts
 * @returns {string}
 */
function formatCounts(counts) {
  return ['L1', 'L2', 'L3', 'L4', 'L5', 'L6'].map((code) => `${code} ${counts[code] ?? 0} 条`).join(' / ');
}

/**
 * 一个文件的「问题项数」= 除 `L4-soft` 外的 finding 数（L4-soft 只提示）。
 *
 * @param {FileResult} result
 * @returns {number}
 */
function problemCount(result) {
  return result.findings.filter((finding) => finding.code !== 'L4-soft').length;
}

/**
 * 一个文件的 `L4-soft` 条数。
 *
 * @param {FileResult} result
 * @returns {number}
 */
function softCount(result) {
  return result.findings.filter((finding) => finding.code === 'L4-soft').length;
}

/**
 * @param {string} arg
 * @returns {string} 解析后的绝对路径
 */
function resolveDatasetPath(arg) {
  if (path.isAbsolute(arg)) return arg;
  const fromCwd = path.resolve(process.cwd(), arg);
  try {
    readFileSync(fromCwd);
    return fromCwd;
  } catch {
    return path.join(REPO_ROOT, arg);
  }
}

function main() {
  // `--body-source <report.json>` 带一个值，所以参数解析不能只用 filters；手写一遍游标。
  /** @type {string[]} */
  const positional = [];
  /** @type {string | null} */
  let bodySourceArg = null;
  let wantJson = false;
  let noFail = false;
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--json') {
      wantJson = true;
    } else if (arg === '--no-fail') {
      noFail = true;
    } else if (arg === '--body-source') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        console.error(`${LOG} --body-source 需要一个报告路径（例如 eval/runs/<ts>/report.json）`);
        return 2;
      }
      bodySourceArg = value;
      i += 1;
    } else if (arg.startsWith('--body-source=')) {
      bodySourceArg = arg.slice('--body-source='.length);
      if (bodySourceArg === '') {
        console.error(`${LOG} --body-source= 后面需要一个报告路径`);
        return 2;
      }
    } else if (arg.startsWith('--')) {
      console.error(`${LOG} 未知参数：${arg}（支持 --json / --no-fail / --body-source <report.json>）`);
      return 2;
    } else {
      positional.push(arg);
    }
  }

  const requested = positional.length > 0 ? positional : [DEFAULT_DATASET];
  const files = requested.map((arg) => (positional.length > 0 ? resolveDatasetPath(arg) : path.join(REPO_ROOT, DEFAULT_DATASET)));

  /** @type {ReturnType<typeof loadBodySource> | null} */
  let bodySource = null;
  /** @type {FileResult[]} */
  const results = [];
  try {
    if (bodySourceArg !== null) bodySource = loadBodySource(resolveDatasetPath(bodySourceArg));
    for (const file of files) results.push(lintFile(file, bodySource));
  } catch (cause) {
    if (cause instanceof LintError) {
      console.error(`${LOG} ${cause.message}`);
      return 2;
    }
    throw cause;
  }

  const totalSamples = results.reduce((sum, r) => sum + r.sampleCount, 0);
  // 「问题数」不含 L4-soft：soft 是提示，评估器那边实际是通过的，计入会让 CI 闸误报。
  const totalFindings = results.reduce((sum, r) => sum + problemCount(r), 0);
  const totalSoft = results.reduce((sum, r) => sum + softCount(r), 0);
  /** @type {Record<string, number>} */
  const totalCounts = { L1: 0, L2: 0, L3: 0, L4: 0, L5: 0, L6: 0 };
  for (const result of results) {
    for (const code of Object.keys(totalCounts)) totalCounts[code] = (totalCounts[code] ?? 0) + (result.counts[code] ?? 0);
  }
  /** @type {{ exact: number, contains: number, missed: number }} */
  const totalL3 = { exact: 0, contains: 0, missed: 0 };
  for (const result of results) {
    totalL3.exact += result.l3Breakdown.exact;
    totalL3.contains += result.l3Breakdown.contains;
    totalL3.missed += result.l3Breakdown.missed;
  }

  if (wantJson) {
    const payload = {
      version: 2,
      scannedAt: new Date().toISOString(),
      ok: totalFindings === 0,
      totals: {
        samples: totalSamples,
        problems: totalFindings,
        problemsSoft: totalSoft,
        byCode: { ...totalCounts, 'L4-soft': totalSoft },
      },
      // 顶层：跨文件的 L3 三档合计（每档是「样本数」，不是「词数」）。
      l3Breakdown: totalL3,
      files: results.map((result) => ({
        file: result.file,
        samples: result.sampleCount,
        problems: problemCount(result),
        problemsSoft: softCount(result),
        byCode: result.counts,
        l2: result.l2,
        l3Breakdown: result.l3Breakdown,
        findings: result.findings,
      })),
    };
    console.log(JSON.stringify(payload, null, 2));
  } else {
    for (const result of results) {
      const relative = path.relative(REPO_ROOT, result.file);
      // 仓库外的文件（例如临时负向夹具）显示绝对路径，`../../../tmp/…` 只会让人难找。
      const label = relative === '' || relative.startsWith('..') ? result.file : relative;
      console.log(`${LOG} ${label}：${result.sampleCount} 条样本`);
      for (const finding of result.findings) {
        console.log(`[${finding.code}] ${finding.sampleId}: ${finding.message}`);
      }
      if (result.l2.skipped) {
        // 裁定 50：没给真实输出就跳过，绝不静默退回人工文本。
        console.log(
          `${LOG} [L2] 跳过：未提供真实模型输出（--body-source）。数据集自带 modelOutput 是人工录制文本，\n` +
            '      不能当作 hits 分母——见 m2-status.md 裁定 50。',
        );
      } else {
        // L2 口径行：分母 >1 的词才说明这条判据在这份数据上有区分力。
        const reused =
          result.l2.reusedWords.length === 0
            ? '没有任何词被 ≥2 条样本复用 ⇒ 本判据在这份数据上只有「1/1 单点命中」，区分力有限'
            : result.l2.reusedWords
                .map((entry) => `「${entry.word}」正文命中 ${entry.num}/${entry.den}（${(entry.hitRate * 100).toFixed(0)}%）`)
                .join('；');
        console.log(
          `${LOG} L2 口径：词长 ≤ ${L2_MAX_WORD_CHARS} 且正文命中率 ≥ ${(result.l2.minHitRate * 100).toFixed(0)}%` +
            `（命中率 = 真实正文含该词的样本数 / 用该词作 mustMention 的样本数）；` +
            `正文来源 ${result.l2.bodySource}（${result.l2.realBodySamples}/${result.l2.total} 条对上了真实输出` +
            `${result.l2.unmatchedSamples > 0 ? `，${result.l2.unmatchedSamples} 条无真实输出、不进分母` : ''}）；` +
            `词表最大分母 ${result.l2.maxDen}；复用词：${reused}`,
        );
        // 裁定点名的三组历史线索：逐组报数，抓不到也要看得到数字。
        for (const clue of result.l2.clueGroups) {
          const detail = clue.words
            .map((entry) =>
              entry.den === 0
                ? `「${entry.word}」未出现在本数据集`
                : `「${entry.word}」${entry.num}/${entry.den}（${(entry.hitRate * 100).toFixed(0)}%）`,
            )
            .join('、');
          console.log(`${LOG} L2 历史线索组 [${clue.group.join(', ')}]：${detail}${clue.present ? '' : '（整组未出现）'}`);
        }
        // 一条都对不上时，L2 报的 0 条**不等于「没有弱词」**——是根本没有数据可判。
        // 不点明的话，把 --body-source 指到别的数据集的报告上，会得到一个假的「干净」。
        if (result.l2.realBodySamples === 0) {
          console.log(
            `${LOG} L2 无数据：${result.l2.total} 条样本没有一条在 --body-source 里找到真实输出，` +
              'L2 这一项实际**没有检查**（上面的 L2 0 条不代表词表干净）。请换一份跑过这份数据集的报告。',
          );
        }
      }
      console.log(
        `${LOG} L1 / L4 的正文来源：数据集自带 modelOutput（人工录制文本，裁定 50）。` +
          '这两项只判「这份输出与自己的判据是否打架」，不测词表宽度。',
      );
      console.log(
        `${LOG} L3 三档：exact ${result.l3Breakdown.exact} / contains ${result.l3Breakdown.contains} / missed ${result.l3Breakdown.missed}` +
          '（exact = mustMention 词等于符号名某段直译；contains = 长串子串命中；missed = 名字可译但 mustMention 没蹭上）',
      );
      const softPart = softCount(result) > 0 ? `，另有 L4-soft 提示 ${softCount(result)} 项（不计入问题数）` : '';
      console.log(
        `总计 ${result.sampleCount} 条样本，问题 ${problemCount(result)} 项（${formatCounts(result.counts)}）${softPart}`,
      );
      if (results.length > 1) console.log('');
    }
    if (results.length > 1) {
      const softPart = totalSoft > 0 ? `，另有 L4-soft 提示 ${totalSoft} 项` : '';
      console.log(
        `合计 ${results.length} 个文件、${totalSamples} 条样本，问题 ${totalFindings} 项（${formatCounts(totalCounts)}）${softPart}；` +
          `L3 三档 exact ${totalL3.exact} / contains ${totalL3.contains} / missed ${totalL3.missed}`,
      );
    }
  }

  if (totalFindings > 0 && !noFail) return 1;
  return 0;
}

process.exitCode = main();
