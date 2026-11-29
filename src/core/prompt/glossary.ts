/**
 * 术语表：加载、按 `01` §3.3 的算法选出本次要注入的条目、拼成 `{{glossary_block}}`。
 *
 * 术语表是**人工维护的慢变资产**（`01` §3.4 第 4 条：不能用模型自举），本文件
 * 只做纯函数式的读取与选择，不做任何模型调用、不写文件、不 import vscode。
 *
 * 为什么注入要做得这么精细：新人卡住的不是类名，是机制（`01` §3.2 的 `kind`
 * 约束）。如果一次把整张表塞进 prompt，既挤占注意力，也会让模型在一句话里
 * 堆术语——正是 §3.4 要避免的递归问题。所以按层限量、按权重排序。
 */

import { readFileSync } from 'node:fs';

/**
 * 术语表条目结构（`01` §3.2）。字段名与顺序必须与设计文档一致，
 * 因为 `version.ts` 的内容哈希按固定字段序列化。
 */
export interface GlossaryEntry {
  id: string;
  term: string;
  aliases: string[];
  kind: 'concept' | 'class' | 'mechanism' | 'hardware' | 'ipc' | 'metric';
  first_layer: 0 | 1 | 2 | 3 | 4;
  one_line: string;
  analogy: string;
  detail: string;
  forbidden_in_one_line: string[];
  related: string[];
  source_refs: string[];
  verified: 'human' | 'model_draft';
  version: number;
}

/**
 * 本函数接受的面板层。**不含 L4**：L4 是追问，走 `chat_messages` 那套对话路径
 * （`02` §1.4），不调本函数；`PanelLayer` 也不含 L4。
 */
export type GlossaryLayer = 'L0' | 'L1' | 'L2' | 'L3';

/**
 * `01` §3.3 第 4 步的数量上限：L0 2 条 / L1 3 条 / L2 5 条 / L3 8 条。
 *
 * **L4（5 条）不在本表内**，因为追问路径不调本函数（见 `GlossaryLayer`）。
 */
const MAX_ENTRIES: Readonly<Record<GlossaryLayer, number>> = Object.freeze({
  L0: 2,
  L1: 3,
  L2: 5,
  L3: 8,
});

/** 层名到 `first_layer` 数值的映射（比较用）。层号与 `01` §3 的层定义一致。 */
const LAYER_INDEX: Readonly<Record<GlossaryLayer, number>> = Object.freeze({
  L0: 0,
  L1: 1,
  L2: 2,
  L3: 3,
});

/**
 * 该层是否只许注入人工确认过的条目（`verified === 'human'`）。
 *
 * 规范原文（`01` §3.3 第 2 步）：「排除 `verified=model_draft`（L0/L1 时）」——
 * 括号限定了作用范围；`01` §3.2 字段约束同口径：「`model_draft` 的条目不得用于
 * **L0/L1** 注入」。所以 L2/L3 允许 `model_draft`，L0/L1 不允许。
 *
 * 为什么按**层名**判断而不是 `layerIndex <= 1`：这条约束是层的属性，不是层号的
 * 属性。写成数字比较会把规则偷偷绑到 `LAYER_INDEX` 的编号上——将来若插入新层或
 * 调整编号，过滤范围会跟着漂移而不报错。按层名写，改动必须显式改这里。
 */
function restrictsToHumanVerified(layer: GlossaryLayer): boolean {
  return layer === 'L0' || layer === 'L1';
}

/** 无命中时的占位文本。与 `01` §2.6 变量表的「空则填」一致。 */
const EMPTY_BLOCK = '（本次无）';

/**
 * `01` §3.3 第 3 步的 `kind` 权重。
 *
 * 文档原文：`mechanism 3 > concept 2 > class 1 > hardware/metric/ipc 1`。
 * `ipc` 与 hardware/metric 同档取 1（01 §3.3），而不是自行给一个更高的权重。
 */
const KIND_WEIGHT: Readonly<Record<GlossaryEntry['kind'], number>> = Object.freeze({
  mechanism: 3,
  concept: 2,
  class: 1,
  hardware: 1,
  metric: 1,
  ipc: 1,
});

const VALID_KINDS: ReadonlySet<string> = new Set([
  'concept', 'class', 'mechanism', 'hardware', 'ipc', 'metric',
]);

const VALID_VERIFIED: ReadonlySet<string> = new Set(['human', 'model_draft']);

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 校验单条术语，返回错误说明（合法时返回 null）。
 *
 * 只校验"结构"（字段在不在、类型对不对、枚举值合不合法），不校验 lint 约束
 * （`one_line ≤20 汉字` 之类，由 `01` §3.4 的 lint 管）。理由：结构错会让
 * 本模块的排序/拼装直接崩，必须在这里拦；字数不合规只是内容质量问题，
 * 不该让请求发不出去。
 */
function validateEntry(value: unknown, index: number): string | null {
  if (!isRecord(value)) return `第 ${index + 1} 条不是对象`;

  for (const key of ['id', 'term', 'one_line', 'analogy', 'detail', 'verified'] as const) {
    if (typeof value[key] !== 'string') return `第 ${index + 1} 条缺少字符串字段 ${key}`;
  }
  for (const key of ['aliases', 'forbidden_in_one_line', 'related', 'source_refs'] as const) {
    if (!isStringArray(value[key])) return `第 ${index + 1} 条缺少字符串数组字段 ${key}`;
  }
  if (typeof value['kind'] !== 'string' || !VALID_KINDS.has(value['kind'])) {
    return `第 ${index + 1} 条的 kind 不是 ${[...VALID_KINDS].join(' / ')} 之一`;
  }
  if (typeof value['verified'] !== 'string' || !VALID_VERIFIED.has(value['verified'])) {
    return `第 ${index + 1} 条的 verified 不是 human / model_draft 之一`;
  }
  const firstLayer = value['first_layer'];
  if (
    typeof firstLayer !== 'number' ||
    !Number.isInteger(firstLayer) ||
    firstLayer < 0 ||
    firstLayer > 4
  ) {
    return `第 ${index + 1} 条的 first_layer 不是 0–4 的整数`;
  }
  if (typeof value['version'] !== 'number') return `第 ${index + 1} 条缺少数字字段 version`;
  return null;
}

/**
 * 从 JSON 文件读术语表。
 *
 * - 文件不存在 → `[]`（M1 允许空表，见契约 §4.2；没有术语表时 `{{glossary_block}}`
 *   会退化成 `（本次无）`，prompt 仍然成立）。
 * - 解析失败 / 结构不对 → 抛错。**不静默跳过坏条目**：术语表手写，一条结构错的
 *   条目最可能意味着整份文件被写坏了（缺失逗号会连带后续多条），静默跳过会让
 *   术语注入悄悄变少而没人发现。
 *
 * 错误消息带路径与期望结构，是为了让维护者不用翻代码就能改。
 */
export function loadGlossary(path: string): GlossaryEntry[] {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return [];
    throw new Error(
      `读取术语表失败：${path}\n  原因：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `术语表不是合法 JSON：${path}\n  原因：${err instanceof Error ? err.message : String(err)}\n` +
        '  期望结构：顶层是数组，每个元素含 id/term/aliases/kind/first_layer/one_line/' +
        'analogy/detail/forbidden_in_one_line/related/source_refs/verified/version（见 01 §3.2）',
    );
  }

  if (!Array.isArray(parsed)) {
    throw new Error(
      `术语表结构不对：${path}\n  顶层必须是数组，实际是 ${typeof parsed}\n` +
        '  期望结构见 01 §3.2：数组元素含 id/term/aliases/kind/first_layer/one_line/' +
        'analogy/detail/forbidden_in_one_line/related/source_refs/verified/version',
    );
  }

  for (const [index, entry] of parsed.entries()) {
    const problem = validateEntry(entry, index);
    if (problem !== null) {
      throw new Error(`术语表结构不对：${path}\n  ${problem}\n  完整字段定义见 01 §3.2`);
    }
  }

  return parsed as GlossaryEntry[];
}

/** 正则元字符转义：术语里有 `C++`、`a.b`、`(IPC)` 这类词，不转义会误匹配或抛错。 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 大小写不敏感的整词匹配。
 *
 * 边界为什么用 `[A-Za-z0-9_]` 而不是 `\b`：
 * - 对英文术语，`\b` 在 `surface_handler` 里会认为 `surface` 后面是词边界（`_`
 *   不是 `\b` 的边界——实际上 `_` 是词字符，所以 `\b` 在这里不匹配，两说法一致）；
 *   显式字符类更好控制：把 `_` 也算作"词内"，`surface` 就不会命中 `surface_handler`
 *   的一部分，避免把标识符碎片当成术语。
 * - 对中文术语，`\b` **根本不存在**（CJK 不是 `\w`），`\b屏幕\b` 在中文句子里
 *   永不命中。故边界只防住 ASCII 字母/数字/下划线，中文词可以在中文串中直接命中。
 */
function buildTermPattern(term: string): RegExp {
  const escaped = escapeRegExp(term);
  return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'gi');
}

/** 统计一个术语（含全部别名）在材料里出现的总次数。 */
function countOccurrences(entry: GlossaryEntry, material: string): number {
  let total = 0;
  const needles = [entry.term, ...entry.aliases].filter((needle) => needle.length > 0);
  for (const needle of needles) {
    const matches = material.match(buildTermPattern(needle));
    total += matches === null ? 0 : matches.length;
  }
  return total;
}

interface Candidate {
  entry: GlossaryEntry;
  occurrences: number;
  score: number;
}

/**
 * `01` §3.3 的选择算法（五步），返回拼好的 `{{glossary_block}}`。
 *
 * 1. 候选抽取：在 `material`（调用方传 `signature + code_body + file_path +
 *    enclosing_context` 的拼接）里做大小写不敏感的整词匹配，命中 `term` 或
 *    `aliases` 之一即为候选。
 * 2. 过滤：`first_layer <= 当前层`；**L0/L1** 排除 `verified = 'model_draft'`
 *    （`01` §3.2 字段约束 / §3.3 第 2 步的括号限定）；L2/L3 允许 `model_draft`
 *    （`01` §3.3 第 2 步只写「L0/L1 时」，§4.2 另把 L2+ 的术语预算抬到 200 汉字）。
 *    排除 `seen`（本次会话已解释过的 id）。
 * 3. 排序：`kind` 权重 + 出现次数，取 top-k。**按文档字面取加法**：
 *    `score = KIND_WEIGHT + occurrences`。这样"机制类优先"在出现次数接近时成立；
 *    出现次数差到 2 以上时，出现得多的条目会反超——这是文档 `+` 的字面含义，
 *    也是"材料里反复出现的词更值得解释"的合理取向。
 * 4. 数量上限：L0 2 条 / L1 3 条 / L2 5 条 / L3 8 条（`01` §3.3 第 4 步；
 *    L4 的 5 条不在此表内，追问路径不调本函数）。
 * 5. 拼成 `id: one_line`，每行一条；无命中返回 `（本次无）`。
 *
 * @param entries 术语表（`loadGlossary` 的结果）
 * @param layer 当前层，决定 `first_layer` 过滤、`verified` 过滤与数量上限
 * @param material 抽取候选的文本材料
 * @param seen 本次会话已解释过的术语 id
 */
export function buildGlossaryBlock(
  entries: GlossaryEntry[],
  layer: GlossaryLayer,
  material: string,
  seen: ReadonlySet<string>,
): string {
  const layerIndex = LAYER_INDEX[layer];
  const humanOnly = restrictsToHumanVerified(layer);

  const candidates: Candidate[] = [];
  for (const entry of entries) {
    // 第 2 步：层级过滤。`first_layer` 大于当前层说明这个概念要靠后面的层才讲得清，
    // 在一句话里出现只会引入需要三段解释的新概念（`01` §3.2 / §3.4 第 3 条）。
    if (entry.first_layer > layerIndex) continue;
    // 第 2 步：`verified` 过滤。**只在 L0/L1 生效**（`01` §3.2「`model_draft` 的
    // 条目不得用于 L0/L1 注入」/ §3.3 第 2 步「排除 `verified=model_draft`（L0/L1
    // 时）」）。L2/L3 允许 `model_draft`：那两层的读者已看过 L0/L1 的基础解释，
    // `01` §3.4 对 `model_draft` 的限制针对的是「一句话里不得引入未解释概念」，
    // 而不是 L2+ 的深度讲解。
    //
    // L0/L1 仍用**正向判断** `=== 'human'` 而不是 `!== 'model_draft'`：以后若扩展
    // `verified` 的取值（比如加 `reviewed`），未显式许可的新值默认被挡在 L0/L1 之外，
    // 是安全的失败方向；反过来写会静默放行。
    //
    // 注意：`data/glossary.json` 当前 15 条全是 `model_draft`，所以 L0/L1 注入恒为空
    // 是设计预期；而 L2/L3 会开始注入其中部分条目——这是规范要求的真实行为变化。
    if (humanOnly && entry.verified !== 'human') continue;
    if (seen.has(entry.id)) continue;

    const occurrences = countOccurrences(entry, material);
    if (occurrences === 0) continue;

    candidates.push({
      entry,
      occurrences,
      score: KIND_WEIGHT[entry.kind] + occurrences,
    });
  }

  // 第 3 步排序：分数降序；同分时权重高者优先，再按出现次数、最后按 id，
  // 保证同样的输入永远得到同样的顺序（否则 prompt 不稳定，前缀缓存也会抖）。
  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const weightDiff = KIND_WEIGHT[b.entry.kind] - KIND_WEIGHT[a.entry.kind];
    if (weightDiff !== 0) return weightDiff;
    if (b.occurrences !== a.occurrences) return b.occurrences - a.occurrences;
    return a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0;
  });

  // 第 4 步：数量上限。同一 id 只取一次（表里重复登记时不该占两个名额）。
  const picked: GlossaryEntry[] = [];
  const pickedIds = new Set<string>();
  for (const candidate of candidates) {
    if (picked.length >= MAX_ENTRIES[layer]) break;
    if (pickedIds.has(candidate.entry.id)) continue;
    pickedIds.add(candidate.entry.id);
    picked.push(candidate.entry);
  }

  // 第 5 步：拼装。超过上限就只给 `id: one_line`，不给 `detail`（§3.3 第 4 步），
  // 所以这里根本不读 `detail`——省下的注意力留给该层真正要用的信息。
  if (picked.length === 0) return EMPTY_BLOCK;
  return picked.map((entry) => `${entry.id}: ${entry.one_line}`).join('\n');
}
