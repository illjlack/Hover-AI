/**
 * 项目会话范围：用户刚刚确认过「我在说这块」，后续追问默认留在这块里。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么需要它
 * ─────────────────────────────────────────────────────────────────────────
 * 实测的失败长这样：用户问「图形子框架从哪开始读」，模型正确推荐
 * `foundation/graphic/graphic_2d`，用户采纳。接着问「渲染节点这块呢」——这一次
 * 本地检索的 top-12 被 `applications/standard/app_samples/...` 占满，推荐里再也
 * 没有真正的引擎入口。原因是**第二问的输入与第一问等价**：`learn` 用整句做键
 * （「图形子框架从哪开始读」≠「渲染节点这块呢」），`ProjectAnswer.scope` 只被拼进
 * 第一问的 QuickPick 展示、从不回流成下一问的输入。
 *
 * 人的对话没有这个问题：确认过模块之后，下一次「这块呢」天然是在那个模块里说的。
 * 本模块把这件事变成显式状态。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么是软约束
 * ─────────────────────────────────────────────────────────────────────────
 * 范围只影响**默认选择与排序**，绝不禁止范围外候选——用户随时可能换话题，而模型
 * 仍有完整的白名单。范围的职责是「别把刚确认过的模块弄丢」，不是「把它锁死」。
 *
 * 纯数据 + 纯函数：不 import vscode、不碰文件系统。
 */

import type { MapEntry } from './types.ts';
import type { ProjectAnswer } from './prompt.ts';

/** 范围是怎么建立/更新的。 */
export type ScopeSource = 'user-confirm' | 'explicit-switch';

/** 一次确认过的模块范围。 */
export interface ProjectScope {
  /** 相对工作区根的 POSIX 路径（目录）。空串表示工作区根。 */
  path: string;
  /** 展示名（目录名 / 模块名）。 */
  name: string;
  /** 一句话职责（来自地图摘要）；空串表示没有。 */
  summary: string;
  source: ScopeSource;
  /** 建立它时用户问的那句话。 */
  phrase: string;
  /** 建立时刻（毫秒）。用于 TTL。 */
  confirmedAt: number;
}

/**
 * 范围的有效期。
 *
 * 实测的阅读会话是分钟级的；45 分钟无项目类交互后，用户很可能已经换了任务，
 * 沿用旧范围反而会把他引回上一个模块。过期只是「不再默认沿用」，不是清空历史。
 */
export const PROJECT_SCOPE_TTL_MS = 45 * 60 * 1000;

/**
 * 「换范围」的显式说法。
 *
 * 覆盖两类：一是「整个项目 / 别的地方」——放宽到全仓；二是「换个模块 / 换个方向」——
 * 用新句子重新检索。都不需要精确解析，剩下的问题文本原样交给检索与模型。
 *
 * **「看看 / 看一下」不在此列**：它们是中文里最常见的中性引导词，`看看渲染节点`
 * 是在**当前范围里**看渲染节点，不是「跳出范围」。把它们当释放会让每一次普通追问
 * 都丢掉刚确认的模块——正是问题 1 的原始形态。
 *
 * **「整个 / 所有 / 其他 / 换」后面必须跟一个范围名词**（项目、模块、方向……）。
 * 这些词单独出现时大多是范围内的普通追问：`整个渲染节点这块呢`、`所有调用者怎么
 * 处理`、`其他语言怎么对接` 都还在问刚确认的那个模块。旧版把那半截名词组写成可选，
 * 这三句会被判成「换范围」，范围被清掉——问题 1 换了个触发词原样复现。现在只有
 * 真的说出了范围名词（`整个项目` / `换个模块`）才算释放。
 */
const WHOLE_PROJECT_PATTERNS: readonly RegExp[] = Object.freeze([
  /^(?:请)?(?:换个|换一个|换一种|别的|其他的?|其他|整个|全部|所有)(?:项目|模块|仓库|子系统|方向|组件|部件|地方)/u,
  /^(?:别的地方|整个项目|全项目|全部模块|所有模块)/u,
  /^(?:看看|看一下|瞧瞧)(?:别的|别的地方|其他地方|整个项目)/u,
]);

/**
 * 从用户的一句话里剥出「要不要用旧范围」。
 *
 * 返回 `released: true` 表示用户明确要求跳出旧范围（此时**不**用 scope，且问题
 * 文本去掉那半句噪声）；`false` 表示沿用。
 */
export function parseScopeIntent(query: string): { released: boolean; rest: string } {
  const trimmed = query.trim();
  for (const pattern of WHOLE_PROJECT_PATTERNS) {
    const match = pattern.exec(trimmed);
    if (match !== null && match[0] !== '') {
      // 「换个模块**里**看看」：范围名词后面常跟一个方位词，它和「换个模块」一样是
      // 句子结构而不是检索内容，一并剥掉；剥完只剩方位词时走下面的整句兜底。
      const rest = trimmed.slice(match[0].length)
        .replace(/^[，,、\s]+/u, '')
        .replace(/^(?:里面|当中|里|中)[，,、\s]*/u, '')
        .trim();
      return { released: true, rest: rest === '' ? trimmed : rest };
    }
  }
  return { released: false, rest: trimmed };
}

/**
 * 由「用户选中的条目」算出一个范围。
 *
 * - 目录条目 → 它自己；
 * - 文件条目（README / bundle / target）→ 它所在目录（用户选文件是在表达「这块」）；
 * - 再向上找最近一个**带摘要**的祖先目录作为 `name`/`summary` 的来源，找不到就用
 *   自己。这与 `project-map.ts` 的 `ownerOf` 同一口径：摘要是作者写的「这块是什么」，
 *   比目录名可靠。
 *
 * 返回 `null` 表示连一个可用目录都算不出来（例如条目路径为空），调用方按「没有范围」
 * 处理。
 */
export function scopeOfEntry(
  entry: MapEntry,
  entries: readonly MapEntry[],
  phrase: string,
  now: number,
  source: ScopeSource = 'user-confirm',
): ProjectScope | null {
  const path = scopePathFor(entry, entries);
  if (path === undefined) return null;
  const withSummary = new Map<string, MapEntry>();
  for (const candidate of entries) {
    if (candidate.kind === 'dir' && candidate.summary !== '' && !withSummary.has(candidate.path)) {
      withSummary.set(candidate.path, candidate);
    }
  }
  // 目标目录本身有摘要就用它；否则向上找最近的带摘要祖先。
  let named = withSummary.get(path);
  if (named === undefined) {
    let dir = path;
    for (;;) {
      const at = dir.lastIndexOf('/');
      if (at < 0) break;
      dir = dir.slice(0, at);
      const hit = withSummary.get(dir);
      if (hit !== undefined) {
        named = hit;
        break;
      }
    }
  }
  const name = named?.name ?? (path === '' ? '' : path.slice(path.lastIndexOf('/') + 1));
  return {
    path,
    name,
    summary: named?.summary ?? '',
    source,
    phrase: phrase.trim(),
    confirmedAt: now,
  };
}

/** 条目的父目录；路径为空（根）返回 `undefined`。 */
function parentDir(path: string): string | undefined {
  if (path === '') return undefined;
  const at = path.lastIndexOf('/');
  return at === -1 ? '' : path.slice(0, at);
}

/**
 * 从所选条目算出的范围目录。
 *
 * 目录条目就是它自己；其余条目取父目录，并且**必须落在地图里**：`scopeStillValid`
 * 的判据是「地图里有以它开头的条目」，而地图不收录 `…/include/pipeline` 这种
 * 没有 marker 文件的深层目录。选中一个源码符号（`kind === 'symbol'`，路径来自
 * 现场扫描、深度常常超过地图的收录边界）后若把范围写成它的父目录，下一问整条
 * 范围校验都会失败——刚确认的模块就丢了，这是问题 1 的原始形态换了条路径复现。
 *
 * 因此父目录不在 `entries` 里时，沿路径向上找**最长的一个确实存在于地图里的
 * 祖先目录**。这比直接退回工作区根好得多：用户选的符号在 `render_service_base`
 * 下，范围就收在 `render_service_base`，仍然是「刚确认的那块」。
 */
function scopePathFor(entry: MapEntry, entries: readonly MapEntry[]): string | undefined {
  const target = entry.kind === 'dir' ? entry.path : parentDir(entry.path);
  if (target === undefined) return undefined;
  const dirs = new Set<string>();
  for (const candidate of entries) {
    if (candidate.kind === 'dir') dirs.add(candidate.path);
  }
  if (target === '' || dirs.has(target)) return target;
  let dir = target;
  for (;;) {
    const at = dir.lastIndexOf('/');
    if (at < 0) break;
    dir = dir.slice(0, at);
    if (dir === '' || dirs.has(dir)) return dir;
  }
  // 一个祖先目录都没有（地图为空或条目路径不在任何已收录目录下）：保留原值，
  // 由 `scopeStillValid` 在下一问判定它已失效，而不是在这里编一个范围。
  return target;
}

/**
 * 旧范围在本轮还成不成立。
 *
 * 判据只有两条：没过期，且路径在**当前地图里**仍然是一个已知目录/文件的前缀。
 * 不读文件系统——地图重建后路径可能已经消失，那时沿用旧范围只会把用户带进空目录。
 */
export function scopeStillValid(
  scope: ProjectScope | null,
  input: { entries: readonly MapEntry[]; now: number; ttlMs?: number },
): boolean {
  if (scope === null) return false;
  const ttl = input.ttlMs ?? PROJECT_SCOPE_TTL_MS;
  if (input.now - scope.confirmedAt > ttl) return false;
  if (scope.path === '') return true;
  const prefix = `${scope.path}/`;
  return input.entries.some((entry) => entry.path === scope.path || entry.path.startsWith(prefix));
}

/**
 * 本轮实际要用的范围。
 *
 * 优先级：
 * 1. 用户明确说「换个模块 / 整个项目」→ 不用旧范围（返回 `null`，让检索按新句子跑）；
 * 2. 旧范围仍有效 → 沿用它（`source` 保留旧值，但**不**刷新时间戳，TTL 才有意义）；
 * 3. 否则 → `null`。
 */
export function resolveProjectScope(input: {
  query: string;
  current: ProjectScope | null;
  entries: readonly MapEntry[];
  now: number;
  ttlMs?: number;
}): ProjectScope | null {
  const intent = parseScopeIntent(input.query);
  if (intent.released) return null;
  return scopeStillValid(input.current, {
    entries: input.entries,
    now: input.now,
    ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }),
  })
    ? input.current
    : null;
}

/**
 * 范围在 prompt 里的那一段（放 user 段，**不进 system**）。
 *
 * 为什么必须进 user：system 段要逐字节稳定才能命中网关的前缀缓存（见
 * `prompt.ts` 的 `SYSTEM_PROMPT` 注释）；范围每一问都可能变，放进 system 等于
 * 每问都让缓存失效。
 *
 * 返回 `''` 表示没有范围，调用方据此不打印任何内容——**保证没有范围时 prompt 与
 * 改造前逐字节相同**，不影响现有快照测试。
 */
export function scopePromptBlock(scope: ProjectScope | null): string {
  if (scope === null) return '';
  const label = scope.path === '' ? '（工作区根）' : scope.path;
  const summary = scope.summary === '' ? '' : `：${scope.summary}`;
  return [
    `【当前会话范围】${label}${summary}`,
    '这一问默认在这个范围内找入口，范围外的候选已单独标注「范围外」。',
    '只有当你判断用户确实在问范围外的东西时才选范围外的候选。',
  ].join('\n');
}

/**
 * 条目是否落在范围内。
 *
 * 只用于**标注**，不用于过滤：`candidateIndex` 的白名单不变，模型仍可自由选。
 */
export function isInScope(path: string, scope: ProjectScope | null): boolean {
  if (scope === null) return true;
  if (scope.path === '') return true;
  return path === scope.path || path.startsWith(`${scope.path}/`);
}

/**
 * 从模型答案里挑一个「本轮的模块范围」。
 *
 * 只在用户已经选中某个真实条目之后调用：`scope` 字段可能为空或指向候选前缀，
 * 用它算不出范围时退回「用户选中的那个条目所在目录」。这是第二问继承范围的来源。
 */
export function scopeFromAnswer(
  answer: ProjectAnswer | null,
  chosen: MapEntry,
  entries: readonly MapEntry[],
  phrase: string,
  now: number,
): ProjectScope | null {
  const scopePath = answer?.scope ?? '';
  if (scopePath !== '') {
    // 规范化为目录条目：模型给的 scope 可能是某个文件路径或候选目录。
    const exact = entries.find((entry) => entry.kind === 'dir' && entry.path === scopePath);
    if (exact !== undefined) return scopeOfEntry(exact, entries, phrase, now);
    // 取**最长**的前缀目录，而不是第一个命中。条目按扫描顺序排列，第一个前缀常常是
    // `foundation` 这种一层宽目录：把范围收窄到它等于把符号扫描从 graphic_2d 放大到
    // 整个图形栈（实测 75k 文件），而且空摘要的祖先目录还会让下一问的范围校验失败。
    const prefix = longestDirPrefix(scopePath, entries);
    if (prefix !== null) return scopeOfEntry(prefix, entries, phrase, now);
  }
  return scopeOfEntry(chosen, entries, phrase, now);
}

/** `target` 的最长祖先目录条目；没有任何祖先时返回 `null`。 */
function longestDirPrefix(target: string, entries: readonly MapEntry[]): MapEntry | null {
  let best: MapEntry | null = null;
  for (const entry of entries) {
    if (entry.kind !== 'dir' || entry.path === '' || entry.path === target) continue;
    if (!target.startsWith(`${entry.path}/`)) continue;
    if (best === null || entry.path.length > best.path.length) best = entry;
  }
  return best;
}
