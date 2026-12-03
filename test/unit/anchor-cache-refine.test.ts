/**
 * `createAnchorCache` 的纠正语义（`refine`）单测：名字被纠正后，缓存里的 `ref` 必须
 * 跟着换 `word` / `character`。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 要钉住的缺陷
 * ─────────────────────────────────────────────────────────────────────────
 * 悬停内容块会在 `Application::init` 这类被正则整段吞掉的限定名上，用文档符号树把名字
 * 纠正成 `init`，然后**用纠正后的名字去解释、把结果写进共享镜像**。而第二次悬停时符号块
 * 是**同步**的、先于内容块运行，它从 `anchorCache.at` 拿到的 `ref` 若仍是纠正前的
 * `Application::init`，`memoryKeyOf` 的键就对不上——「定义」链接与低置信度提示只在第一次
 * 悬停出现，第二次凭空消失。
 *
 * 单测口径：`refine` 之后 `at` 返回的 `ref` 必须与「内容块用来写镜像的那一份」逐字段
 * 相同（`word` 与 `character`），而其余身份字段（`documentVersion` 等）保持首次构造值。
 *
 * 为什么能纯 Node 测：`createAnchorCache` 只碰 `document.uri.toString()`、`document.version`
 * 与 `document.getWordRangeAtPosition`，不触碰别的 vscode 成员。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

/** `'vscode'` 的最小桩：只实现 `createAnchorCache` 路径上真正会碰到的成员。 */
const VSCODE_STUB = `
export const workspace = {
  // 单根工作区：所有文件都在 /ws 下。\`relativePathOf\` 只用到 folder.uri.fsPath。
  getWorkspaceFolder: () => ({ uri: { scheme: 'file', fsPath: '/ws', path: '/ws' }, name: 'ws', index: 0 }),
};
export default { workspace };
`;

const VSCODE_STUB_HOOK =
  'data:text/javascript,' +
  encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'vscode') {
    return { url: ${JSON.stringify('data:text/javascript,' + encodeURIComponent(VSCODE_STUB))}, shortCircuit: true, format: 'module' };
  }
  return nextResolve(specifier, context);
}`);

register(VSCODE_STUB_HOOK);

const adaptersPromise = import('../../src/vscode/adapters.ts');

/** 极简 range（只实现 `isEqual` / `contains` 之外被 `refine` 用到的 `start`）。 */
function rangeOf(startLine: number, startChar: number, endLine: number, endChar: number): never {
  return {
    start: { line: startLine, character: startChar },
    end: { line: endLine, character: endChar },
    isEqual(other: { start: { line: number; character: number }; end: { line: number; character: number } }): boolean {
      return other.start.line === startLine && other.start.character === startChar
        && other.end.line === endLine && other.end.character === endChar;
    },
  } as never;
}

/**
 * 假文档：第 0 行 `  void Application::init();` 在任意列上返回整段 `Application::init`
 * 的取词范围（与生产 `[\w:~]+` 的「整段吞掉」同形）。
 */
function makeDocument(fsPath = '/ws/src/a.cpp'): never {
  const wordStart = 7;
  const wordEnd = wordStart + 'Application::init'.length;
  const source = '  void Application::init();';
  return {
    uri: { scheme: 'file', fsPath, path: fsPath, toString: () => `file://${fsPath}` },
    version: 3,
    languageId: 'cpp',
    // 两种调用：不带 range 时给全文（`documentRevisionOf` 的哈希），带 range 时切一段
    // （`anchorAt` 用它取词）。
    getText: (range?: { start: { character: number }; end: { character: number } }) =>
      range === undefined ? source : source.slice(range.start.character, range.end.character),
    getWordRangeAtPosition: () => rangeOf(0, wordStart, 0, wordEnd),
  } as never;
}

function at(line: number, character: number): never {
  return { line, character } as never;
}

test('refine：名字被纠正后，后续 at() 返回的 ref.word / character 跟着换', async () => {
  const { createAnchorCache } = await adaptersPromise;
  const cache = createAnchorCache(8);
  const document = makeDocument();
  const position = at(0, 18); // 光标停在 `init` 上（整段取词范围之内）

  const before = cache.at(document, position);
  assert.ok(before !== null);
  assert.equal(before.ref.word, 'Application::init', '首次取词是正则的整段结果');

  // 内容块纠正：文档符号树给出 `init` 的窄范围，字母从第 19 列开始。
  const refined = { wordRange: rangeOf(0, 19, 0, 23), word: 'init' };
  cache.refine(document, position, refined!);

  const after = cache.at(document, position);
  assert.ok(after !== null);
  assert.equal(after.ref.word, 'init', 'ref 必须跟着换成纠正后的名字');
  assert.equal(after.ref.character, 19, 'character 必须与内容块用来写镜像的那一份一致');
  assert.equal(after.ref.line, before.ref.line, '行号不变');
  assert.equal(after.ref.documentVersion, 3, '其余身份字段保持首次构造值');
  assert.equal(after.ref.relPath, 'src/a.cpp');
  assert.equal(after.anchor.word, 'init', 'anchor 也换成纠正后的范围与名字');
});

test('refine：名字没变时不动 character（整段取词与符号树一致是常态）', async () => {
  const { createAnchorCache } = await adaptersPromise;
  const cache = createAnchorCache(8);
  const document = makeDocument();
  const position = at(0, 18);

  const before = cache.at(document, position);
  assert.ok(before !== null);
  const target = { wordRange: rangeOf(0, 7, 0, 23), word: 'Application::init' };
  cache.refine(document, position, target);

  const after = cache.at(document, position);
  assert.ok(after !== null);
  assert.equal(after.ref.character, before.ref.character, '名字相同就不该动抽取用的光标列');
});

test('refine：没有首次锚点时不造新项（后续 at() 仍走正常的取词）', async () => {
  const { createAnchorCache } = await adaptersPromise;
  const cache = createAnchorCache(8);
  const document = makeDocument();
  const position = at(0, 18);

  cache.refine(document, position, { wordRange: rangeOf(0, 19, 0, 23), word: 'init' });
  const built = cache.at(document, position);
  // `ref` 的其余字段只有 `buildAnchor` 会填；`refine` 若凭空造项，这里会拿到纠正后的
  // `init` 与一份缺字段的 `ref`，那正是「纠正结果挂在一个没有身份的锚点上」。
  assert.ok(built !== null);
  assert.equal(built.ref.word, 'Application::init', 'refine 不得凭空插入一条锚点');
  assert.equal(built.ref.character, 7);
});
