/**
 * `src/core/command-text.ts` 单测。
 *
 * 只覆盖两条规则，但两条都有真实后果（见被测文件头）：
 * - `isBlankToken`：空令牌被写进 SecretStorage 会让网关探测发一次必然 401 的请求，
 *   状态栏从「未配置令牌」错变成「鉴权失败」；
 * - `describeAnchor`：状态栏与日志里的符号展示串，必须与 `hover-state.ts` 的
 *   `symbolSubtitle` 同构，否则同一个符号两处显示不一致。
 *
 * 不 import vscode、不读写任何文件。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { describeAnchor, isBlankToken } from '../../src/core/command-text.ts';

/* ------------------------------------------------------------------ */
/* isBlankToken                                                        */
/* ------------------------------------------------------------------ */

test('isBlankToken: undefined（用户按 Esc 取消）算空', () => {
  assert.equal(isBlankToken(undefined), true);
});

test('isBlankToken: 空串算空——绝不能存进 SecretStorage', () => {
  assert.equal(isBlankToken(''), true);
});

test('isBlankToken: 只有空白字符算空（含制表符与换行）', () => {
  assert.equal(isBlankToken('   '), true);
  assert.equal(isBlankToken('\t\n '), true);
});

test('isBlankToken: 有实际字符就算有值（前后空白不影响判定）', () => {
  assert.equal(isBlankToken('abc'), false);
  assert.equal(isBlankToken('  sk-abc  '), false);
  // 长度 1 的最小非空值也要被接受：多短的令牌是用户的事，不是判定的事。
  assert.equal(isBlankToken('x'), false);
});

test('isBlankToken: 内嵌空格不改变判定（不是「空白」而是「含空白的有值串」）', () => {
  assert.equal(isBlankToken('a b'), false);
});

/* ------------------------------------------------------------------ */
/* describeAnchor                                                      */
/* ------------------------------------------------------------------ */

test('describeAnchor: 有 word 时写成 `word · relPath:line`', () => {
  assert.equal(
    describeAnchor('render_service/core/rs_main_thread.cpp', 268, 'ConsumeFrozenSurfaceBuffers'),
    'ConsumeFrozenSurfaceBuffers · render_service/core/rs_main_thread.cpp:268',
  );
});

test('describeAnchor: word 为 null 时只写位置', () => {
  assert.equal(describeAnchor('foo/bar.cpp', 1, null), 'foo/bar.cpp:1');
});

test('describeAnchor: word 为空串时也只写位置（不留下悬空的 ` · `）', () => {
  assert.equal(describeAnchor('foo/bar.cpp', 42, ''), 'foo/bar.cpp:42');
});

test('describeAnchor: 行号是 1-based 原样使用，不做任何加减', () => {
  assert.equal(describeAnchor('a.cpp', 1, 'x'), 'x · a.cpp:1');
});
