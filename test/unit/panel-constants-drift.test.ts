/**
 * `media/panel.js` ↔ `src/core/panel-model.ts` 的**手抄常量漂移守卫**。
 *
 * 背景：`media/panel.js` 是手写的 webview 脚本（不是 esbuild 产物），它把
 * `panel-model.ts` 里的几组口径**逐字重抄了一遍**：
 * - `SECTION_TITLE`（四层段标题，一句话概括 / 详细解释 / 深入解释 / 相关调用）；
 * - `LEVEL_LABELS`（编辑器面板顶部分级条，必须与同名分区的标题逐字相同）；
 * - `DEFAULT_COLLAPSED`（只有 L3 默认折叠）；
 * - `TOOLS`（定位 / 复制两个按钮的 id 与 label）；
 * - `ELAPSED_HINT_MS = 8000` 与超时文案；
 * - stale 判定（`turn.bodyHash !== currentBodyHash`）。
 *
 * 这些常量目前与 `panel-model.ts` 一致，但没有任何测试跑过 `media/panel.js`，
 * 改了一边而漏改另一边时不会有人发现——用户看到的就是「段标题变英文/折叠态错乱/
 * 超时提示不出来/stale 标注反了」这类静默劣化。本文件补上这条守卫。
 *
 * 为什么是**读源码文本 + 正则提取**而不是 `import`：`media/panel.js` 是浏览器侧
 * 脚本，顶层就调用 `acquireVsCodeApi()` 并引用 `document` / `window`，直接 import
 * 会在 Node 下抛错。做法与 `test/unit/extension-manifest.test.ts` 读
 * `PANEL_VIEW_TYPE` 一致：只认「赋值语句」这一种写法，抽不到就让测试失败并给出
 * 修复提示，**绝不静默跳过**——静默跳过等于守卫不存在。
 *
 * `src/core/panel-model.ts` 不 import vscode，可以直接 import。但注意
 * `SECTION_TITLE` / `DEFAULT_COLLAPSED` / `PANEL_TOOLS` / `ELAPSED_HINT_MS` 都是
 * **模块私有**（未 `export`），能拿到它们的公开口径是 `toRenderTree()` 的产出与
 * `needsStaleBadge()`——这正是 `panel.js` 渲染时依赖的那份语义，所以用它做期望值
 * 来源，比去 import 私有常量更贴近真实契约。
 *
 * 注意：本守卫**只防文本漂移**，不验证 webview 实际渲染行为（那需要真实 DOM /
 * VS Code webview 宿主，不在纯 Node 单测范围内）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  initialState,
  needsStaleBadge,
  toRenderTree,
  type ChatTurn,
  type PanelLayer,
} from '../../src/core/panel-model.ts';

/* ------------------------------------------------------------------ */
/* 定位与读取                                                          */
/* ------------------------------------------------------------------ */

/**
 * 仓库根目录（含 `src/core` 的那一层）。
 *
 * 与 `architecture.test.ts` / `extension-manifest.test.ts` 的 `findRepoRoot` 同构：
 * 从 cwd 逐级向上找，不用 `import.meta.url`（主 tsconfig 按 CommonJS 检查，
 * `import.meta` 会报 TS1470）。
 */
function findRepoRoot(startDir: string = process.cwd()): string {
  let dir = startDir;
  for (;;) {
    if (existsSync(join(dir, 'src', 'core'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`找不到含 src/core 的仓库根（从 ${startDir} 向上查找到文件系统根）`);
    }
    dir = parent;
  }
}

const REPO_ROOT = findRepoRoot();
const PANEL_JS = join(REPO_ROOT, 'media', 'panel.js');
const PANEL_JS_SOURCE = readFileSync(PANEL_JS, 'utf8');

/** 提取失败时的统一提示：告诉改的人该把什么改回来。 */
const EXTRACT_HINT = '若确实要改写法，请同步更新本测试（test/unit/panel-constants-drift.test.ts）的正则';

/* ------------------------------------------------------------------ */
/* 提取器：只认「var X = 字面量」这一种赋值形态                          */
/* ------------------------------------------------------------------ */

/**
 * 从 `media/panel.js` 源码里抽出 `SECTION_TITLE = { L0: '…', … }`。
 *
 * 用 `var|let|const` 兼容声明关键字变化，`[\s\S]*?` 容忍对象内换行、缩进与注释；
 * 只匹配**赋值本身**，不依赖文件其余内容，所以别处新增渲染代码不会误伤。
 */
function parseSectionTitle(source: string): Record<string, string> {
  const match = /(?:var|let|const)\s+SECTION_TITLE\s*=\s*\{([\s\S]*?)\};/.exec(source);
  assert.ok(match, `在 media/panel.js 里找不到 "var SECTION_TITLE = { … }"。${EXTRACT_HINT}`);
  const body = match[1] as string;

  const result: Record<string, string> = {};
  const re = /\b(L\d)\s*:\s*(['"])(.*?)\2/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    result[m[1] as string] = m[3] as string;
  }
  assert.equal(Object.keys(result).length, 4, `SECTION_TITLE 应含 L0–L3 四个键，实际 ${JSON.stringify(result)}`);
  return result;
}

/** 抽出 `LEVEL_LABELS = { L1: '…', L2: '…', L3: '…' }`（编辑器面板顶部分级条文案）。 */
function parseLevelLabels(source: string): Record<string, string> {
  const match = /(?:var|let|const)\s+LEVEL_LABELS\s*=\s*\{([\s\S]*?)\};/.exec(source);
  assert.ok(match, `在 media/panel.js 里找不到 "var LEVEL_LABELS = { … }"。${EXTRACT_HINT}`);
  const body = match[1] as string;

  const result: Record<string, string> = {};
  const re = /\b(L\d)\s*:\s*(['"])(.*?)\2/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    result[m[1] as string] = m[3] as string;
  }
  assert.equal(Object.keys(result).length, 3, `LEVEL_LABELS 应含 L1–L3 三个键，实际 ${JSON.stringify(result)}`);
  return result;
}

/** 抽出 `DEFAULT_COLLAPSED = { L0: false, …, L3: true }`。 */
function parseDefaultCollapsed(source: string): Record<string, boolean> {
  const match = /(?:var|let|const)\s+DEFAULT_COLLAPSED\s*=\s*\{([^}]*)\}/.exec(source);
  assert.ok(match, `在 media/panel.js 里找不到 "var DEFAULT_COLLAPSED = { … }"。${EXTRACT_HINT}`);
  const body = match[1] as string;

  const result: Record<string, boolean> = {};
  const re = /\b(L\d)\s*:\s*(true|false)\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    result[m[1] as string] = m[2] === 'true';
  }
  assert.equal(
    Object.keys(result).length,
    4,
    `DEFAULT_COLLAPSED 应含 L0–L3 四个键，实际 ${JSON.stringify(result)}`,
  );
  return result;
}

/** 抽出 `TOOLS = [ { id: 'locate', label: '定位' }, … ]`，保持数组顺序。 */
function parseTools(source: string): { id: string; label: string }[] {
  const match = /(?:var|let|const)\s+TOOLS\s*=\s*\[([\s\S]*?)\];/.exec(source);
  assert.ok(match, `在 media/panel.js 里找不到 "var TOOLS = [ … ]"。${EXTRACT_HINT}`);
  const body = match[1] as string;

  const result: { id: string; label: string }[] = [];
  const re = /\{\s*id\s*:\s*(['"])([^'"]*)\1\s*,\s*label\s*:\s*(['"])([^'"]*)\3\s*\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    result.push({ id: m[2] as string, label: m[4] as string });
  }
  assert.ok(result.length > 0, '未能提取任何 TOOLS 按钮');
  return result;
}

/** 抽出 `ELAPSED_HINT_MS = <数字>`。 */
function parseElapsedHintMs(source: string): number {
  const match = /(?:var|let|const)\s+ELAPSED_HINT_MS\s*=\s*(\d+)\s*;/.exec(source);
  assert.ok(match, `在 media/panel.js 里找不到 "var ELAPSED_HINT_MS = <数字>;"。${EXTRACT_HINT}`);
  return Number(match[1]);
}

/** 抽出 `ELAPSED_HINT_TEXT = '…'`。 */
function parseElapsedHintText(source: string): string {
  const match = /(?:var|let|const)\s+ELAPSED_HINT_TEXT\s*=\s*(['"])(.*?)\1\s*;/.exec(source);
  assert.ok(match, `在 media/panel.js 里找不到 "var ELAPSED_HINT_TEXT = '…';"。${EXTRACT_HINT}`);
  return match[2] as string;
}

/**
 * 抽出 stale 判定 `function isStale(turn, currentBodyHash) { return …; }` 的返回表达式。
 *
 * 只取函数体里的 `return <expr>;`，不整段匹配文件，所以函数前后新增代码不影响。
 */
function parseStaleExpression(source: string): string {
  const match = /function\s+isStale\s*\([^)]*\)\s*\{\s*return\s+([^;]+);\s*\}/.exec(source);
  assert.ok(match, `在 media/panel.js 里找不到 "function isStale(…) { return …; }"。${EXTRACT_HINT}`);
  return (match[1] as string).replace(/\s+/g, ' ').trim();
}

/* ------------------------------------------------------------------ */
/* 期望值：取自 panel-model.ts 的公开口径                               */
/* ------------------------------------------------------------------ */

/** `toRenderTree` 的四个分区 → 段标题表（L0–L3）。 */
function modelSectionTitles(): Record<string, string> {
  const sections = toRenderTree(initialState()).sections;
  const result: Record<string, string> = {};
  for (const section of sections) result[section.key] = section.title;
  return result;
}

/** `toRenderTree` 的四个分区 → 默认折叠表（L0–L3）。 */
function modelDefaultCollapsed(): Record<string, boolean> {
  const sections = toRenderTree(initialState()).sections;
  const result: Record<string, boolean> = {};
  for (const section of sections) result[section.key] = section.collapsed;
  return result;
}

/** `toRenderTree` 头部工具行（id + label，保持顺序）。 */
function modelTools(): { id: string; label: string }[] {
  return toRenderTree(initialState()).header.tools.map((tool) => ({ id: tool.id, label: tool.label }));
}

/** 构造一轮追问，只关心 bodyHash。 */
function turnWithHash(bodyHash: string | null): ChatTurn {
  return { question: 'q', answer: 'a', at: 1, bodyHash };
}

/* ------------------------------------------------------------------ */
/* 1. 段标题                                                            */
/* ------------------------------------------------------------------ */

test('漂移：panel.js 的 SECTION_TITLE 与 toRenderTree 的四层标题逐字符相等', () => {
  const actual = parseSectionTitle(PANEL_JS_SOURCE);
  const expected = modelSectionTitles();

  // 逐键先比对，失败时能直接看出是哪一层的标题漂了。
  const layers: PanelLayer[] = ['L0', 'L1', 'L2', 'L3'];
  for (const layer of layers) {
    assert.equal(
      actual[layer],
      expected[layer],
      `分区标题漂移：${layer} 在 panel.js 里是 ${JSON.stringify(actual[layer])}，` +
        `panel-model.ts（toRenderTree）给的是 ${JSON.stringify(expected[layer])}`,
    );
  }
  assert.deepEqual(actual, expected);
});

test('漂移：panel.js 的分级条文案 LEVEL_LABELS 与同名分区的 SECTION_TITLE 逐字相等', () => {
  // 分级条按钮和它展开的分区必须同名：早先按钮写「角色 / 原因 / 关系」、分区写
  // 「在这里的角色 / 为什么这么写 / 关联与数据流」，同一个东西两个名字，读者要自己映射。
  const labels = parseLevelLabels(PANEL_JS_SOURCE);
  const titles = modelSectionTitles();
  const layers: PanelLayer[] = ['L1', 'L2', 'L3'];
  for (const layer of layers) {
    assert.equal(
      labels[layer],
      titles[layer],
      `分级条文案与分区标题不一致：${layer} 按钮写 ${JSON.stringify(labels[layer])}，` +
        `分区标题是 ${JSON.stringify(titles[layer])}`,
    );
  }
});

/* ------------------------------------------------------------------ */
/* 2. 默认折叠态                                                        */
/* ------------------------------------------------------------------ */

test('漂移：panel.js 的 DEFAULT_COLLAPSED 与 toRenderTree 的 collapsed 逐键相等', () => {
  const actual = parseDefaultCollapsed(PANEL_JS_SOURCE);
  const expected = modelDefaultCollapsed();

  const layers: PanelLayer[] = ['L0', 'L1', 'L2', 'L3'];
  for (const layer of layers) {
    assert.equal(
      actual[layer],
      expected[layer],
      `默认折叠态漂移：${layer} 在 panel.js 里是 ${String(actual[layer])}，` +
        `panel-model.ts（toRenderTree）给的是 ${String(expected[layer])}`,
    );
  }
  assert.deepEqual(actual, expected);
});

/* ------------------------------------------------------------------ */
/* 3. 工具按钮                                                          */
/* ------------------------------------------------------------------ */

test('漂移：panel.js 的 TOOLS 与 toRenderTree 的 header.tools 顺序与内容一致', () => {
  const actual = parseTools(PANEL_JS_SOURCE);
  const expected = modelTools();
  assert.deepEqual(
    actual,
    expected,
    `工具按钮漂移：panel.js TOOLS=${JSON.stringify(actual)}，` +
      `panel-model.ts 的 header.tools=${JSON.stringify(expected)}`,
  );
});

/* ------------------------------------------------------------------ */
/* 4. 8 秒超时阈值与文案                                                */
/* ------------------------------------------------------------------ */

test('漂移：panel.js 的 ELAPSED_HINT_MS 恰是 toRenderTree 的阈值（等于不提示，+1 才提示）', () => {
  const hintMs = parseElapsedHintMs(PANEL_JS_SOURCE);
  const hintText = parseElapsedHintText(PANEL_JS_SOURCE);

  // panel-model.ts 的判定是 `busyElapsedMs > ELAPSED_HINT_MS`（严格大于）。
  // 用 panel.js 抄来的这个数字去撞模型的边界，两边口径不一致时必然有一侧对不上。
  const atThreshold = toRenderTree({ ...initialState(), busyElapsedMs: hintMs }).chat.elapsedLabel;
  assert.equal(
    atThreshold,
    null,
    `panel.js 的 ELAPSED_HINT_MS=${hintMs} 与模型阈值不一致：` +
      `在 ${hintMs}ms 时模型不应提示，实际给了 ${JSON.stringify(atThreshold)}`,
  );

  const overThreshold = toRenderTree({ ...initialState(), busyElapsedMs: hintMs + 1 }).chat.elapsedLabel;
  assert.equal(
    overThreshold,
    hintText,
    `panel.js 的 ELAPSED_HINT_TEXT 与模型文案不一致：` +
      `模型在 ${hintMs + 1}ms 给的是 ${JSON.stringify(overThreshold)}，panel.js 写的是 ${JSON.stringify(hintText)}`,
  );
});

/* ------------------------------------------------------------------ */
/* 5. stale 判定                                                        */
/* ------------------------------------------------------------------ */

test('漂移：panel.js 的 isStale 与 needsStaleBadge 同规则（bodyHash 严格不等）', () => {
  // 先把模型侧语义钉死：两边都 null 视为没变；一边有一边没有、或值不同都算变更。
  const cases: ReadonlyArray<readonly [string | null, string | null, boolean]> = [
    ['h1', 'h1', false],
    ['h1', 'h2', true],
    [null, null, false],
    [null, 'h1', true],
    ['h1', null, true],
  ];
  for (const [turnHash, currentHash, expected] of cases) {
    assert.equal(
      needsStaleBadge(turnWithHash(turnHash), currentHash),
      expected,
      `needsStaleBadge(${JSON.stringify(turnHash)}, ${JSON.stringify(currentHash)}) 应为 ${expected}`,
    );
  }

  // panel.js 不能执行，只能核对表达式文本：必须是 bodyHash 的严格不等，
  // 而不是 `===`（反向）或某种容错比较（例如两边 null 时也算变更）。
  assert.equal(
    parseStaleExpression(PANEL_JS_SOURCE),
    'turn.bodyHash !== currentBodyHash',
    'panel.js 的 isStale 判定式与 panel-model.ts 的 needsStaleBadge 不一致',
  );

  // 标注文案存在（面板上要显示的「代码已变更」）。
  assert.match(PANEL_JS_SOURCE, /['"]代码已变更['"]/, 'panel.js 里找不到 stale 标注文案「代码已变更」');
});

/* ------------------------------------------------------------------ */
/* 6. 自检：提取管线本身能发现漂移                                       */
/* ------------------------------------------------------------------ */

test('自检：把 panel.js 的标题/工具改一个字符，提取结果必须与模型不等（证明守卫非空转）', () => {
  // 只扫真实文件证明不了「比对逻辑有效」：正则写错、提取永远返回空表时也可能全绿。
  // 这里用一段被故意改坏的文本喂进同一套提取器，要求比较结果**必须**不一致。

  const brokenTitle = PANEL_JS_SOURCE.replace("'一句话概括'", "'一句话概括（漂移）'");
  assert.notEqual(brokenTitle, PANEL_JS_SOURCE, '自检失败：没能替换掉标题文案，自检本身无效');
  assert.notDeepEqual(
    parseSectionTitle(brokenTitle),
    modelSectionTitles(),
    '自检失败：标题被改动后仍判定一致——漂移检测管线没有生效',
  );

  const brokenTools = PANEL_JS_SOURCE.replace("label: '定位'", "label: '定位（漂移）'");
  assert.notEqual(brokenTools, PANEL_JS_SOURCE, '自检失败：没能替换掉工具 label，自检本身无效');
  assert.notDeepEqual(
    parseTools(brokenTools),
    modelTools(),
    '自检失败：工具 label 被改动后仍判定一致——漂移检测管线没有生效',
  );
});
