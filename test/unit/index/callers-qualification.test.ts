/**
 * callers 的限定名判定（`src/core/index/calls.ts` 的 `collectSameFileCalls`）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 这份测试要钉住的一件事：末段裸名相同 ≠ 同一个函数
 * ─────────────────────────────────────────────────────────────────────────
 * 实测反例（`rs_main_thread.cpp`）：`RSMainThread::Init` 是本文件里唯一的 `Init`
 * 定义，于是 `ambiguous === false`，旧实现对「末段叫 `Init`」的调用点**完全不做
 * 限定检查**，把 `RSUniHwcEventManager::GetInstance().Init()`、`receiver_->Init()`、
 * `processor->Init()` 等 9 处全算成了它的调用方。这是**往 prompt 写假事实**，
 * 比「查不到」严重。
 *
 * 夹具都用真实世界形态：方法定义写在类外、`Class::method` 限定 declarator、
 * 被调类只出现不定义（定义在别的头文件里）。这样才复现「本文件唯一同名」的前提。
 *
 * 每个用例同时钉住「该认的认」与「不该认的不认」，防止把过滤收窄到误伤裸调用。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { initSyntax } from '../../../src/core/parse/treesitter.ts';
import type { SyntaxHandle } from '../../../src/core/parse/treesitter.ts';
import { collectSameFileCalls } from '../../../src/core/index/calls.ts';
import type { CollectedCalls } from '../../../src/core/index/calls.ts';

const REPO_ROOT = process.cwd();
const REL_PATH = 'src/rs_main_thread.cpp';

let syntax: SyntaxHandle;

test.before(async () => {
  syntax = await initSyntax(REPO_ROOT);
});

test.after(() => {
  syntax.dispose();
});

/** 解析夹具并跑一次同文件扫描；`self` 只填本模块真正读取的三个字段。 */
function scan(
  source: string,
  self: { name: string; scope: string | null; startLine: number },
): CollectedCalls {
  const tree = syntax.parse(source, REL_PATH);
  assert.notEqual(tree, null, '夹具必须能被 C++ 语法解析');
  try {
    return collectSameFileCalls(tree?.rootNode as never, self as never, REL_PATH);
  } finally {
    tree?.delete();
  }
}

/** 调用方名字列表（`callers === null` 时为空数组，只用于「不该包含谁」的断言）。 */
function callerNames(calls: CollectedCalls): string[] {
  return (calls.callers ?? []).map((edge) => edge.name);
}

/* ------------------------------------------------------------------ */
/* 1. 主夹具：裸调用 / 本类限定调用要认，receiver 链与其他类要不认        */
/* ------------------------------------------------------------------ */

/**
 * `Init` 在本文件只有**一份**定义（`RSMainThread::Init`），所以 `ambiguous === false`
 * ——这正是旧缺陷暴露的分支。第 13-16 行 `MainLoop` 是真正的调用方；第 18-24 行
 * `RegisterHwcEvent` 里的四个 `Init` 全都指向别处（`Init` 是别处的成员/静态方法）。
 */
const MAIN_CPP = [
  'namespace OHOS {',                                     // 1
  'namespace Rosen {',                                    // 2
  'void Helper() { }',                                    // 3
  '',                                                     // 4
  'void BareCaller() {',                                  // 5
  '    Helper();',                                        // 6
  '}',                                                    // 7
  '',                                                     // 8
  'void RSMainThread::Init() {',                          // 9
  '    Helper();',                                        // 10
  '}',                                                    // 11
  '',                                                     // 12
  'void RSMainThread::MainLoop() {',                      // 13
  '    Init();',                                          // 14
  '    RSMainThread::Init();',                            // 15
  '}',                                                    // 16
  '',                                                     // 17
  'void RSMainThread::RegisterHwcEvent() {',              // 18
  '    RSUniHwcEventManager::GetInstance().Init();',       // 19
  '    OtherClass::Init();',                              // 20
  '    processor->Init();',                               // 21
  '    receiver_->Init();',                               // 22
  '    renderThreadParams_.Init();',                      // 23
  '}',                                                    // 24
  '} // namespace Rosen',                                 // 25
  '} // namespace OHOS',                                  // 26
  '',
].join('\n');

test('callers：裸调用 Init() 仍被认作调用方（常规同名解析，不能被收窄误伤）', () => {
  const calls = scan(MAIN_CPP, { name: 'Init', scope: 'OHOS::Rosen::RSMainThread', startLine: 9 });
  // `MainLoop` 里第 14 行是裸调用、第 15 行是本类限定调用，两条属于同一个调用方。
  assert.deepEqual(calls.callers, [
    { name: 'RSMainThread::MainLoop', relPath: REL_PATH, line: 13 },
  ]);
});

test('callers：裸调用 Helper() 仍被认作调用方（自由函数跨类外的常规形态）', () => {
  const calls = scan(MAIN_CPP, { name: 'Helper', scope: 'OHOS::Rosen', startLine: 3 });
  assert.deepEqual(
    callerNames(calls),
    ['RSMainThread::Init', 'BareCaller'],
    '第 6 行与第 10 行都是真正调 Helper 的裸调用',
  );
  // 反证：`Init` 那两处 receiver 链不叫 Helper，不能被混进来。
  assert.ok(!callerNames(calls).includes('RSMainThread::MainLoop'));
});

test('callers：RegisterHwcEvent 里的 Init 指向别处，整体不得算作调用方', () => {
  const calls = scan(MAIN_CPP, { name: 'Init', scope: 'OHOS::Rosen::RSMainThread', startLine: 9 });
  assert.ok(
    !callerNames(calls).includes('RSMainThread::RegisterHwcEvent'),
    '第 19-23 行的 Init 分别属于 RSUniHwcEventManager / OtherClass / processor 等，不是本类 Init',
  );
});

/* ------------------------------------------------------------------ */
/* 2. receiver 链：没有任何调用方时必须是 null，不是 []                 */
/* ------------------------------------------------------------------ */

const RECEIVER_ONLY_CPP = [
  'namespace OHOS {',                                     // 1
  'namespace Rosen {',                                    // 2
  'void RSMainThread::Init() {',                          // 3
  '}',                                                    // 4
  '',                                                     // 5
  'void RSMainThread::RegisterHwcEvent() {',              // 6
  '    RSUniHwcEventManager::GetInstance().Init();',       // 7
  '    processor->Init();',                               // 8
  '    receiver_->Init();',                               // 9
  '    renderThreadParams_.Init();',                      // 10
  '}',                                                    // 11
  '} // namespace Rosen',                                 // 12
  '} // namespace OHOS',                                  // 13
  '',
].join('\n');

test('callers：receiver 链（-> 与 .）一律不认，唯一调用点也只剩 null', () => {
  const calls = scan(RECEIVER_ONLY_CPP, { name: 'Init', scope: 'OHOS::Rosen::RSMainThread', startLine: 3 });
  assert.equal(
    calls.callers,
    null,
    'receiver 的类型 tree-sitter 不知道（04 §2.6），认下来就是假事实',
  );
});

/* ------------------------------------------------------------------ */
/* 3. 类名不同、方法同名的限定调用不认                                    */
/* ------------------------------------------------------------------ */

const OTHER_CLASS_CPP = [
  'namespace OHOS {',                                     // 1
  'namespace Rosen {',                                    // 2
  'void RSMainThread::Init() {',                          // 3
  '}',                                                    // 4
  '',                                                     // 5
  'void RSMainThread::OnVsync() {',                       // 6
  '    OtherClass::Init();',                              // 7
  '}',                                                    // 8
  '} // namespace Rosen',                                 // 9
  '} // namespace OHOS',                                  // 10
  '',
].join('\n');

test('callers：OtherClass::Init() 与 RSMainThread::Init 同名但不同类，不认', () => {
  const calls = scan(OTHER_CLASS_CPP, { name: 'Init', scope: 'OHOS::Rosen::RSMainThread', startLine: 3 });
  assert.equal(calls.callers, null);
  assert.ok(!callerNames(calls).includes('RSMainThread::OnVsync'));
});

/* ------------------------------------------------------------------ */
/* 4. 限定名与本类相容时要认（防止过滤过头）                              */
/* ------------------------------------------------------------------ */

const QUALIFIED_OK_CPP = [
  'namespace OHOS {',                                     // 1
  'namespace Rosen {',                                    // 2
  'void RSMainThread::Init() {',                          // 3
  '}',                                                    // 4
  '',                                                     // 5
  'void RSMainThread::Restore() {',                       // 6
  '    RSMainThread::Init();',                            // 7
  '}',                                                    // 8
  '} // namespace Rosen',                                 // 9
  '} // namespace OHOS',                                  // 10
  '',
].join('\n');

test('callers：RSMainThread::Init() 与 self.scope 相容，必须认', () => {
  const calls = scan(QUALIFIED_OK_CPP, { name: 'Init', scope: 'OHOS::Rosen::RSMainThread', startLine: 3 });
  assert.deepEqual(calls.callers, [{ name: 'RSMainThread::Restore', relPath: REL_PATH, line: 6 }]);
});

/* ------------------------------------------------------------------ */
/* 5. 裸函数（self.scope === null）：带 :: 的调用不认，裸调用要认         */
/* ------------------------------------------------------------------ */

const FREE_FN_CPP = [
  'void Free() { }',                                      // 1
  '',                                                     // 2
  'void UseFree() {',                                     // 3
  '    Free();',                                          // 4
  '}',                                                    // 5
  '',                                                     // 6
  'void UseQualified() {',                                // 7
  '    NS::Free();',                                      // 8
  '}',                                                    // 9
  '',
].join('\n');

test('callers：self.scope 为 null 时 NS::Free() 不认作本人，裸 Free() 仍认', () => {
  const calls = scan(FREE_FN_CPP, { name: 'Free', scope: null, startLine: 1 });
  assert.deepEqual(
    calls.callers,
    [{ name: 'UseFree', relPath: REL_PATH, line: 3 }],
    '带 :: 的调用说明 Free 属于 NS 这个作用域，而 self 没有外层作用域，不可能是它',
  );
  assert.ok(!callerNames(calls).includes('UseQualified'));
});
