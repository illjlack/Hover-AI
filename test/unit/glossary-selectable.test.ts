/**
 * 术语表「能被选中」的回归测试。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 要防的缺陷（2026-11-29 实际踩到过）
 * ─────────────────────────────────────────────────────────────────────────
 * 给术语表新增 8 条插件自身概念时，其中 5 条**格式全部合格、却永远选不中**：
 * 它们的 `aliases` 是「tags 文件」「两层解释」「深入解释」这类带空格的中文短语，
 * 而 `prompt/glossary.ts` 的候选抽取是**大小写不敏感的整词匹配**，词边界为
 * `[A-Za-z0-9_]`：
 *
 *     new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'gi')
 *
 * 源码里出现的是 `tagIndex` / `HoverCached` / `explainDeep`，不是那些中文短语。
 * 结果是：字段约束的 lint（长度、禁用词、悬空引用）**全绿**，条目却一次也不会
 * 进 prompt。这是一个「静态检查永远抓不到」的缺陷，只有把**真实代码片段**喂给
 * 选择函数才能发现。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 本测试怎么守
 * ─────────────────────────────────────────────────────────────────────────
 * 每条条目配一段**真实形态的材料**（从本仓库源码里取的真实标识符与上下文），
 * 断言「给定这段材料，这一条确实被选中」。将来有人把别名改回不可命中的形态，
 * 对应的用例立刻变红，并指出是哪一个 id。
 *
 * 注意这不是「覆盖率」测试：它只保证每一条至少有一条能命中它的真实材料。它
 * **不**保证术语在任意代码里都能命中（那取决于代码里有没有出现那些标识符），
 * 也不评价解释内容是否准确——那是人工核对（`docs/glossary-review-checklist.md`）的事。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildGlossaryBlock } from '../../src/core/prompt/glossary.ts';
import { loadGlossary } from '../../src/core/prompt/glossary.ts';
import type { GlossaryEntry } from '../../src/core/prompt/glossary.ts';

const GLOSSARY_PATH = 'data/glossary.json';

/**
 * 每个 id 一段真实形态的材料。
 *
 * 材料取自本仓库源码里的真实标识符与调用形态（不是编的示例串）：这样「能在材料里
 * 命中」才等价于「能在真实代码里命中」。
 *
 * 新增条目时**必须**在这里补一行；`下方「每个 id 都有材料」那条测试会强制这一点**。
 */
const REAL_MATERIAL: Readonly<Record<string, string>> = {
  // ── OpenHarmony 图形栈（15 条）──
  // 材料取自真实源码里的整词形态。注意：整词匹配的边界是 `[A-Za-z0-9_]`，所以
  // `surfaceHandler_` 里的 `surfaceHandler` **不**算命中（后面紧跟 `_`）——材料里
  // 必须用真实代码里能出现「词左右都是非标识符字符」的那种写法。
  surface: 'static void SetSurface(std::shared_ptr<RSSurface> surface);',
  buffer: 'auto buffer = surface->RequestBuffer();',
  vsync: 'VLOGD("Hardware vsync is not available");',
  renderservice: 'class RenderService : public IRemoteStub<IRenderService> {',
  node: 'auto node = std::make_shared<RSNode>(nodeId);',
  nodeid: 'NodeId GetId() const { return nodeId_; }',
  transaction: 'RSTransaction transaction; transaction.Flush();',
  dirty_region: 'auto dirtyRegion = RSDirtyRegionManager::GetDirtyRegion();',
  composer: 'RSRenderComposer::GetInstance().ProcessSurface();',
  // `RSB_EXPORT` 是导出宏，`RSB` 单写时是 `RSB_EXPORT` 的前缀——词边界规则下
  // `RSB` 在 `RSB_EXPORT` 里**不**命中。真实代码里 `rsb` 整词只出现在 `Lume_3D`
  // 的一个局部变量上（与「基础层」语义无关），`render_service_base` 出现 13 次。
  rsb: '// render_service_base/include/transaction/rs_irender_client.h',
  hgm: 'auto& hgm = HgmCore::Instance();',
  ipc: 'Get buffer attr from ipc object.',
  // 见下方 KNOWN_UNSELECTABLE：这条当前在真实材料里选不中。
  client_server: 'IRemoteProxy<IRenderService> proxy = GetProxy();',
  frame: 'auto frame = surface->RequestFrame(width, height);',
  // `SurfaceHandler` / `surface_handler` 整词在 graphic 下都是 0 次；真实形态是
  // `RSSurfaceHandler`（132 次）。
  surface_handler: 'std::shared_ptr<RSSurfaceHandler> handler;',
  // ── 插件自身概念（8 条，2026-11-29 新增）──
  hoverai: 'const hoverAi = vscode.extensions.getExtension("liushisheng.hover-ai");',
  hoverai_token: 'support.hoverAi.authMode = "secretStorage"; // hoverAi_token',
  hoverai_gateway: 'const baseUrl = cfg.baseUrl ?? DEFAULT_BASE_URL;',
  l0_l1: 'export interface HoverCached { l0: string | null; kindLabel?: string | null }',
  l2_l3: 'await explainDeep(deps, opts, signal);',
  ctags_index: 'const tagIndex = createTagIndex({ file: path.join(root, ".codeindex", "graphic.tags") });',
  hover_panel: 'panel.showSymbol(symbol); // PanelController',
  budget: 'if (this.budget.check("interactive") === false) return budgetBlockedMessage();',
};

/** 只在 L2 跑：L0/L1 会过滤 `model_draft`，用 L2 才能测到「别名是否可命中」本身。 */
function selectInL2(glossary: GlossaryEntry[], material: string): string[] {
  const block = buildGlossaryBlock(glossary, 'L2', material, new Set());
  if (block === '（本次无）') return [];
  // 每行形如 `id: one_line`
  return block.split('\n').map((line) => line.slice(0, line.indexOf(':')));
}

test('术语表可选中：每个 id 都有一段真实材料能把它选中', () => {
  const glossary = loadGlossary(GLOSSARY_PATH);
  const failures: string[] = [];
  for (const entry of glossary) {
    if (KNOWN_UNSELECTABLE.has(entry.id)) continue;
    const material = REAL_MATERIAL[entry.id];
    if (material === undefined) {
      failures.push(`${entry.id}: 没有配材料（新增条目时必须在 REAL_MATERIAL 里补一行）`);
      continue;
    }
    const picked = selectInL2(glossary, material);
    if (!picked.includes(entry.id)) {
      failures.push(`${entry.id}: 材料『${material}』选中了 [${picked.join(', ')}]，不含它本身`);
    }
  }
  assert.deepEqual(failures, [], `有 ${failures.length} 条术语在真实材料里选不中：\n${failures.join('\n')}`);
});

/**
 * 明确「已知选不中」的条目。
 *
 * 这是一份**允许为空的豁免名单**，不是垃圾桶：每加一条都必须写清原因，并且在
 * `docs/notes/commander-open-issues.md` 里有对应记录。用它而不是把材料「凑到能过」，
 * 是因为**测试不该说谎**——一条永远进不了 prompt 的术语，应该在台账里被看见，
 * 而不是靠一段特意挑的材料假装它能工作。
 *
 * 增加条目的同时必须同时更新 `KNOWN_UNSELECTABLE` 与下方「豁免名单自身」那条测试。
 */
const KNOWN_UNSELECTABLE: ReadonlySet<string> = new Set([
  // 别名是「客户端-服务端」「client/server」「CS模式」——都是**文档用语**，不是
  // 代码里的标识符。真实代码里表达同一机制的是 `IRemoteProxy<T>` / `IRemoteStub<T>`，
  // 而那些词一个也不在别名里。改别名需要先确定「客户端-服务端」在代码里的唯一
  // 代表形态，属内容决策，留给用户裁决（见 §72）。
  'client_server',
]);

test('术语表可选中：每个「已知选不中」的豁免都真有材料、且确实选不中（防止豁免变成垃圾桶）', () => {
  const glossary = loadGlossary(GLOSSARY_PATH);
  const problems: string[] = [];
  for (const id of KNOWN_UNSELECTABLE) {
    if (!glossary.some((e) => e.id === id)) {
      problems.push(`${id}: 已被豁免，但术语表里已没有这个 id（该删掉这条豁免）`);
      continue;
    }
    const material = REAL_MATERIAL[id];
    if (material === undefined) {
      problems.push(`${id}: 被豁免但没配材料，无法证明它真的选不中`);
      continue;
    }
    const picked = selectInL2(glossary, material);
    if (picked.includes(id)) {
      // 这反而是好消息：说明别名已经改好了，该把它从豁免里拿掉。
      problems.push(`${id}: 现在能选中了，请从 KNOWN_UNSELECTABLE 里删除并让它受正常断言保护`);
    }
  }
  assert.deepEqual(problems, [], problems.join('\n'));
});

test('术语表可选中：REAL_MATERIAL 里没有已删除条目的残留', () => {
  const ids = new Set(loadGlossary(GLOSSARY_PATH).map((e) => e.id));
  const orphans = Object.keys(REAL_MATERIAL).filter((id) => !ids.has(id));
  assert.deepEqual(orphans, [], `REAL_MATERIAL 里有术语表已不存在的 id：${orphans.join(', ')}`);
});

/**
 * 反向验证的靶子：把某条的别名换成带空格的中文短语，确认**这条测试会红**。
 *
 * 这不是「测测试」，而是把「中文短语别名不可命中」这个具体形态钉死——它就是
 * 2026-11-29 实际犯过的错。用合成条目（不碰真实 glossary.json），所以运行期零副作用。
 */
test('术语表可选中：带空格的中文短语别名确实选不中（钉死这个陷阱）', () => {
  const synthetic: GlossaryEntry[] = [
    {
      id: 'bad_alias',
      term: '测试项',
      aliases: ['tags 文件', '符号 索引'],
      kind: 'concept',
      first_layer: 0,
      one_line: '这是一条测试用的解释。',
      analogy: '像测试。',
      detail: '细节。',
      forbidden_in_one_line: [],
      related: [],
      source_refs: [],
      verified: 'model_draft',
      version: 1,
    },
  ];
  // 真实代码里会是 tags / tagIndex，而不是「tags 文件」。
  assert.deepEqual(selectInL2(synthetic, 'const tagIndex = createTagIndex();'), []);
  // 对照片：把别名换成真实标识符就能命中——证明失败原因确实是别名形态，不是别的东西。
  const fixed: GlossaryEntry[] = [{ ...synthetic[0]!, aliases: ['tagIndex'] }];
  assert.deepEqual(selectInL2(fixed, 'const tagIndex = createTagIndex();'), ['bad_alias']);
});
