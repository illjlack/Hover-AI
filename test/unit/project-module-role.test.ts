/**
 * `src/core/project/module-role.ts` 的单元测试。
 *
 * 钉住的是三条「宁可不填，也不要编」的边界：
 *
 * 1. **没有摘要就不填**：目录名不是职责说明，拿 `rosen` 当「模块角色」只会让模型
 *    把目录名当成作者写下的定义。
 * 2. **只取首句**：README 首段常是一整段；`{{module_role}}` 那一行要的是一句定位。
 * 3. **找不到就近的摘要就向祖先爬**：真实仓库里 `…/pipeline/main_thread` 是入册目录
 *    但没有 README，直连命中率实测为 0%；`graphic_2d` 的摘要就写在路径里。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_MODULE_ROLE_CHARS,
  moduleRoleForPath,
  moduleRoleOf,
} from '../../src/core/project/module-role.ts';
import type { MapEntry } from '../../src/core/project/types.ts';

function entry(summary: string, path = 'a/b/c'): MapEntry {
  return { path, kind: 'dir', name: path.slice(path.lastIndexOf('/') + 1), summary, moduleId: 'a/b/c' };
}

test('moduleRoleOf：没有条目 / 空摘要 → null', () => {
  assert.equal(moduleRoleOf(null), null);
  assert.equal(moduleRoleOf(undefined), null);
  assert.equal(moduleRoleOf(entry('')), null);
  assert.equal(moduleRoleOf(entry('   ')), null);
  // 只有 Markdown 标记、剥完什么都不剩，也按空处理。
  assert.equal(moduleRoleOf(entry('**  **')), null);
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

test('moduleRoleOf：剥掉 Markdown 强调与链接，正文里的下划线保留', () => {
  // 真实仓库里 README 首段常写成 `**Graphic子系统** 提供了图形接口能力`。
  assert.equal(moduleRoleOf(entry('**Graphic子系统** 提供了图形接口能力')), 'Graphic子系统 提供了图形接口能力');
  assert.equal(
    moduleRoleOf(entry('See [the guide](https://example.invalid/x) for rs_interface_proxy')),
    'See the guide for rs_interface_proxy',
  );
  assert.equal(moduleRoleOf(entry('<a name="x"></a>音频框架的播放通路')), '音频框架的播放通路');
});

test('moduleRoleOf：摘要只是重复目录名时按「没有摘要」处理', () => {
  // 真实仓库里 `bundle.json` 的 description 常常等于组件名本身，没有任何职责信息。
  assert.equal(moduleRoleOf({ path: 'a/graphic_3d', kind: 'dir', name: 'graphic_3d', summary: 'graphic_3d', moduleId: 'a/graphic_3d' }), null);
  assert.equal(moduleRoleOf({ path: 'a/b', kind: 'dir', name: 'b', summary: ' b ', moduleId: 'a/b' }), null);
  // 只差分隔符的写法也是同一个名字：`graphic_surface` vs `"graphic surface"`。
  assert.equal(moduleRoleOf({ path: 'a/graphic_surface', kind: 'dir', name: 'graphic_surface', summary: 'graphic surface', moduleId: 'a/graphic_surface' }), null);
});

test('moduleRoleForPath：就近条目只有「重复目录名」时继续向祖先爬', () => {
  const lookup = lookupWith([
    { path: 'a/b/c', kind: 'dir', name: 'c', summary: 'c', moduleId: 'a/b/c' },
    entry('外层模块：负责把图画到屏幕上', 'a/b'),
  ]);
  assert.equal(moduleRoleForPath(lookup, 'a/b/c/x.cpp'), '外层模块：负责把图画到屏幕上');
});

test('moduleRoleOf：超长时截断并带省略号，长度不超过上限', () => {
  const long = '绘'.repeat(MAX_MODULE_ROLE_CHARS + 20);
  const role = moduleRoleOf(entry(long));
  assert.ok(role !== null);
  assert.equal(Array.from(role).length, MAX_MODULE_ROLE_CHARS);
  assert.ok(role.endsWith('…'));
});

test('moduleRoleOf：截断按字符而不是 UTF-16 码元，不会切坏 emoji/罕用字', () => {
  const long = '🙂'.repeat(MAX_MODULE_ROLE_CHARS + 5);
  const role = moduleRoleOf(entry(long));
  assert.ok(role !== null);
  const chars = Array.from(role);
  assert.equal(chars.length, MAX_MODULE_ROLE_CHARS);
  assert.equal(chars[chars.length - 1], '…');
  assert.ok(chars.slice(0, -1).every((c) => c === '🙂'), '不能留下半个代理对');
});

/** 造一个只有指定路径有条目的假查询：返回**最近**的已收录祖先（与真实服务同语义）。 */
function lookupWith(entries: readonly MapEntry[]) {
  const byPath = new Map(entries.map((e) => [e.path, e]));
  return {
    moduleForPath(relPath: string): MapEntry | null {
      let current = relPath;
      for (;;) {
        const hit = byPath.get(current);
        if (hit !== undefined) return hit;
        const parent = current.lastIndexOf('/');
        if (parent <= 0) return null;
        current = current.slice(0, parent);
      }
    },
  };
}

test('moduleRoleForPath：就近条目有摘要时直接用', () => {
  const lookup = lookupWith([entry('就近的模块说明', 'a/b/c')]);
  assert.equal(moduleRoleForPath(lookup, 'a/b/c/d/e.cpp'), '就近的模块说明');
});

test('moduleRoleForPath：就近条目没摘要时向祖先爬（真实仓库的 render_service 情形）', () => {
  const lookup = lookupWith([
    entry('', 'a/b/c/d/e'),
    entry('外层模块：负责把图画到屏幕上', 'a/b'),
  ]);
  assert.equal(moduleRoleForPath(lookup, 'a/b/c/d/e/f.cpp'), '外层模块：负责把图画到屏幕上');
});

test('moduleRoleForPath：一路都没有摘要 → null，不拿目录名编', () => {
  const lookup = lookupWith([entry('', 'a/b/c'), entry('', 'a/b'), entry('', 'a')]);
  assert.equal(moduleRoleForPath(lookup, 'a/b/c/x.cpp'), null);
});

test('moduleRoleForPath：空路径 / 查不到任何条目 → null', () => {
  const lookup = lookupWith([entry('有摘要', 'a')]);
  assert.equal(moduleRoleForPath(lookup, ''), null);
  assert.equal(moduleRoleForPath(lookupWith([]), 'x/y.cpp'), null);
});

test('moduleRoleForPath：爬升取的是条目路径的父级，不会死循环', () => {
  // 若实现错写成「按文件路径再查一次」，同一文件会反复命中同一空摘要条目而卡死。
  let calls = 0;
  const lookup = {
    moduleForPath(relPath: string): MapEntry | null {
      calls += 1;
      assert.ok(calls < 20, '必须严格向上移动，不能原地打转');
      if (relPath === 'a/b/c/d/x.cpp' || relPath.startsWith('a/b/c/d/')) return entry('', 'a/b/c/d');
      if (relPath === 'a/b/c') return entry('', 'a/b/c');
      if (relPath === 'a/b') return entry('根模块的说明', 'a/b');
      return null;
    },
  };
  assert.equal(moduleRoleForPath(lookup, 'a/b/c/d/x.cpp'), '根模块的说明');
});
