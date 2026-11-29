/**
 * L2 / L3 的 `fields` → 面板正文的**纯格式化**。
 *
 * 为什么单独一个文件、且放在 `src/core/`：
 * - `explainDeep` 返回的 `fields` 是 `Record<string, string>`（`core/explain-deep.ts`），
 *   没有现成的渲染函数；面板需要的是 `LayerState.content.text` 这样一段**纯文本**。
 *   把「字段 → 文本」的规则抽成纯函数，才能用 `node --test` 直接覆盖（不启动 vscode）。
 * - `src/core/**` 禁止 import vscode（`test/unit/architecture.test.ts` 逐文件扫描），
 *   本文件因此只碰字符串，不做任何 IO、不读文件、无副作用。
 *
 * 与 `adapters.hoverCachedToLayerState` 的同一条硬约束：**`text` 是纯文本，不是
 * markdown**。`media/panel.js` 用 `body.textContent = text` 渲染（`media/panel.js`
 * 的 content 分支），不解析 markdown，所以这里**不能**加 `**标题**` 这类标记——
 * 面板上会原样显示星号。小标题用「标题：」+ 换行的普通文本。
 *
 * 空字段纪律：某个字段缺失或为纯空白时**整段跳过**（连标题一起），不留「只有标题、
 * 下面没有内容」的空壳。全部字段都空时返回 `null`，由调用方决定翻成 `failed`
 * 还是别的——**绝不返回空字符串**：webview 会把空串渲染成一块空白，用户以为坏了。
 */

import type { LayerState } from './panel-model.ts';
import type { PrevLayers } from './prompt/deep.ts';
import { GatewayError } from './llm/errors.ts';
import { SymbolNotFoundError } from './explain.ts';

/** L2 的字段顺序与中文小标题（顺序即展示顺序，出处见 `core/llm/schema.ts` 的 L2 schema）。 */
const L2_SECTIONS: readonly { key: string; title: string }[] = Object.freeze([
  { key: 'what', title: '它做什么' },
  { key: 'why', title: '为什么这样写' },
  { key: 'trap', title: '容易踩的坑' },
  { key: 'note', title: '补充说明' },
]);

/** L3 的字段顺序与中文小标题（`upstream` → `itself` → `downstream`）。 */
const L3_SECTIONS: readonly { key: string; title: string }[] = Object.freeze([
  { key: 'upstream', title: '谁调用它' },
  { key: 'itself', title: '它自己' },
  { key: 'downstream', title: '它调用谁' },
]);

/**
 * 把 `explainDeep` 的字段渲染成面板正文。
 *
 * @param layer `'L2' | 'L3'`，决定字段顺序与小标题（L2 四段、L3 三段）
 * @param fields `parseLayerOutput` 解出的字段（L2: what/why/trap/note；L3: upstream/itself/downstream）
 * @param truncatedFields 被长度上限截断的字段名；非空时在末尾追加一句明确说明
 * @returns 可直接放进 `LayerState.content.text` 的纯文本；**没有任何可展示内容时为 `null`**
 */
export function formatDeepFields(
  layer: 'L2' | 'L3',
  fields: Readonly<Record<string, string>>,
  truncatedFields: readonly string[] = [],
): string | null {
  const sections = layer === 'L2' ? L2_SECTIONS : L3_SECTIONS;
  const blocks: string[] = [];

  for (const section of sections) {
    const value = fields[section.key];
    // 缺失或纯空白 → 整段跳过，不留空标题（`undefined.trim()` 会抛，先判类型）。
    if (typeof value !== 'string' || value.trim() === '') continue;
    blocks.push(`${section.title}：\n${value.trim()}`);
  }

  // 一段都没有：返回 null（不是空串）。调用方据此转成 failed，避免 webview 显示空白块。
  if (blocks.length === 0) return null;

  if (truncatedFields.length > 0) {
    // 字段名去重后再列，避免模型/解析层给出重复项时出现「why、why」。
    const names = [...new Set(truncatedFields)];
    blocks.push(`以下字段因长度上限被截断：${names.join('、')}`);
  }

  return blocks.join('\n\n');
}

/**
 * 把 `explainDeep` 的失败翻成面板的 `LayerState.failed`（纯函数，`node --test` 可覆盖）。
 *
 * 三条约束：
 * 1. **绝不返回 `skeleton`**。骨架在 webview 上是永不结束的呼吸灰条，`setLayer` 对
 *    skeleton→skeleton 是空操作（`docs/notes/commander-open-issues.md` §34.3 记录了这个
 *    坑已踩三次）。失败就必须是 `failed`，带一句可读原因，让用户看到重试按钮。
 * 2. `GatewayError` 用它的 `toUserMessage()`：错误分类（鉴权/限流/超时/网络…）在
 *    `core/llm/errors.ts` 里已经定好，这里再写一套只会有第二个口径。
 * 3. `SymbolNotFoundError` 单独给一条文案：它不是网关问题，重试无意义，要说清是
 *    「这一行没有可解释的符号」，而不是「请求失败」。
 *
 * 消息一律非空（`failed` 的 `message` 为空会让面板出现一个没有文字的红块）。
 */
export function deepFailureToLayerState(err: unknown): LayerState {
  if (err instanceof SymbolNotFoundError) {
    // 用固定句子，不拼接 `err.message` 里那串 CLI 口径的「请把光标放在…或用 --symbol」：
    // 面板用户没有命令行参数可加，那段建议只会误导。
    return { kind: 'failed', message: '这一行没有可解释的符号（请点在函数/方法/类等具名符号上）' };
  }
  if (err instanceof GatewayError) {
    return { kind: 'failed', message: err.toUserMessage() };
  }
  const detail = err instanceof Error ? err.message : String(err);
  return { kind: 'failed', message: `深度解释失败：${detail === '' ? '未知错误' : detail}` };
}

/**
 * 「读者已经看过的 L0/L1」的进程内小容量缓存（供面板 L2/L3 的 `buildDeepPrompt` 用）。
 *
 * 为什么需要它：`PanelDeps.requestLayer(symbol, layer, signal)` 拿不到面板的
 * `state.layers`（那是 `PanelController` 的私有状态），而 L2/L3 的 prompt 需要删掉
 * 「读者已经看过的那几行」。在 `registerPanel` 的闭包里维护一份旁路缓存，就不必改
 * `PanelDeps.requestLayer` 的签名（那会牵动 `src/vscode/panel.ts` 与它的测试）。
 *
 * 容量的理由：键是 `symbolId`，会随用户浏览的符号无限增长。面板同一时刻只展示一个
 * 符号，历史符号的 L0/L1 只在「切回去再展开」时有微弱价值，所以只保留最近 N 个
 * （默认 32，够覆盖一次会话里的来回切换），超出按最久未使用淘汰（LRU）。
 *
 * 只记录**成功**得到的层级：失败/取消时传入 `null` 是空操作，旧值保留——L2 的 prompt
 * 宁可多带几行「读者已看过」，也不要把一次网络失败误当成「读者没看过」。
 */
export interface PrevLayersStore {
  /** 取该符号已记录的 L0/L1；没有记录时返回 `{ l0: null, l1: null }`（不插入条目）。 */
  get(symbolId: string): PrevLayers;
  /** 记录 L0 的一句话；`null`/空串为无操作（失败时保留旧值）。 */
  recordL0(symbolId: string, text: string | null): void;
  /** 记录 L1 的 what/why；`null` 或任一段为空为无操作。 */
  recordL1(symbolId: string, l1: { what: string; why: string } | null): void;
  /** 当前条目数（测试用于核对容量上限）。 */
  readonly size: number;
}

/** 默认容量：32 个符号。理由见 {@link PrevLayersStore}。 */
export const PREV_LAYERS_CAPACITY = 32;

export function createPrevLayersStore(capacity: number = PREV_LAYERS_CAPACITY): PrevLayersStore {
  // `Map` 的插入顺序即 LRU 顺序：每次命中/写入都把键删了重插（移到队尾）。
  const map = new Map<string, PrevLayers>();
  const limit = Number.isFinite(capacity) && capacity > 0 ? Math.floor(capacity) : 1;

  const touch = (symbolId: string): PrevLayers | undefined => {
    const hit = map.get(symbolId);
    if (hit === undefined) return undefined;
    map.delete(symbolId);
    map.set(symbolId, hit);
    return hit;
  };

  const store = (symbolId: string, next: PrevLayers): void => {
    map.delete(symbolId);
    map.set(symbolId, next);
    while (map.size > limit) {
      const oldest = map.keys().next();
      if (oldest.done === true) break;
      map.delete(oldest.value);
    }
  };

  return {
    get(symbolId) {
      const hit = touch(symbolId);
      if (hit === undefined) return { l0: null, l1: null };
      // 返回副本：调用方（prompt 组装）只读，但不应能改到缓存里的那一份。
      return { l0: hit.l0, l1: hit.l1 === null ? null : { what: hit.l1.what, why: hit.l1.why } };
    },
    recordL0(symbolId, text) {
      if (text === null || text === '') return;
      const current = map.get(symbolId) ?? { l0: null, l1: null };
      store(symbolId, { l0: text, l1: current.l1 });
    },
    recordL1(symbolId, l1) {
      if (l1 === null || l1.what === '' || l1.why === '') return;
      const current = map.get(symbolId) ?? { l0: null, l1: null };
      store(symbolId, { l0: current.l0, l1: { what: l1.what, why: l1.why } });
    },
    get size() {
      return map.size;
    },
  };
}
