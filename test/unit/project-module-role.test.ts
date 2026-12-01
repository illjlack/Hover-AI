/**
 * `src/core/project/module-role.ts` 的单元测试。
 *
 * 钉住的是一条「宁可不填，也不要编」的边界：
 *
 * 1. **没有摘要就不填**：目录名不是职责说明，拿 `rosen` 当「模块角色」只会让模型
 *    把目录名当成作者写下的定义。
 * 2. **只取首句**：README 首段常是一整段；`{{module_role}}` 那一行要的是一句定位。
 * 3. **英文句点不误伤版本号**：`v1.2` 里的点后面跟数字，不是句末。
 * 4. **超长截断带省略号**：不悄悄砍半个词。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { MAX_MODULE_ROLE_CHARS, moduleRoleOf } from '../../src/core/project/module-role.ts';
import type { MapEntry } from '../../src/core/project/types.ts';

function entry(summary: string): MapEntry {
  return { path: 'a/b/c', kind: 'dir', name: 'c', summary, moduleId: 'a/b/c' };
}

test('moduleRoleOf：没有条目 / 空摘要 → null', () => {
  assert.equal(moduleRoleOf(null), null);
  assert.equal(moduleRoleOf(undefined), null);
  assert.equal(moduleRoleOf(entry('')), null);
  assert.equal(moduleRoleOf(entry('   ')), null);
});

test('moduleRoleOf：取中文句末标点前的第一句', () => {
  assert.equal(
    moduleRoleOf(entry('渲染服务进程的服务端实现：收应用发来的改动，组织上屏流程。下面还有更多细节。')),
    '渲染服务进程的服务端实现：收应用发来的改动，组织上屏流程',
  );
});

test('moduleRoleOf：没有句末标点时保留全文', () => {
  assert.equal(moduleRoleOf(entry('绘制引擎：把图形画到画布上')), '绘制引擎：把图形画到画布上');
});

test('moduleRoleOf：英文句点只在后跟空白或结尾时算句末，不截断 v1.2', () => {
  assert.equal(moduleRoleOf(entry('Version v1.2 release notes')), 'Version v1.2 release notes');
  assert.equal(moduleRoleOf(entry('A graphics engine. It draws.')), 'A graphics engine');
});

test('moduleRoleOf：超长时截断并带省略号，长度不超过上限', () => {
  const long = '绘'.repeat(MAX_MODULE_ROLE_CHARS + 20);
  const role = moduleRoleOf(entry(long));
  assert.ok(role !== null);
  assert.equal(role.length, MAX_MODULE_ROLE_CHARS);
  assert.ok(role.endsWith('…'));
});
