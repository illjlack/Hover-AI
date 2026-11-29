/**
 * `extractSymbol` 的 tree 生命周期回归测试（真实缺陷：wasm 侧 Tree 不 delete 会持续吃内存）。
 *
 * ## 为什么不用「断言调用了一次 delete」的纯桩
 *
 * 单看桩确实只是在数调用次数，但这里要防的**不是**「有没有写 delete」这一行代码，
 * 而是「所有退出路径都经过同一个释放点」——`extractSymbol` 有四个出口
 * （ArkTS 分支 / `tree === null` / `findSymbolAt` 返回 null / 正常返回），
 * 外加「处理中途抛异常」这条。任何一条漏掉就是一次泄漏，而泄漏本身在功能上不可见，
 * 上游的 hover 卡片、缓存都照常工作，只有进程内存曲线会慢慢爬。
 * 桩在这里的作用是**把真实 Tree 换成可计数的包装**：`rootNode` 仍然转发给真实
 * tree-sitter 产物（所以定位逻辑没有被打桩换掉），只把 `delete()` 拦下来计数。
 * 「安装陷阱的包装不改变被测实现的行为」这一点，最后一条用例用真实 handle 的
 * 内存增长另行证明（`extract-memory.test.ts`）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { extractSymbol } from '../../../src/core/parse/extract.ts';
import { initSyntax } from '../../../src/core/parse/treesitter.ts';
import type { SyntaxHandle } from '../../../src/core/parse/treesitter.ts';

const REPO_ROOT = process.cwd();
let real: SyntaxHandle;

test.before(async () => {
  // `Parser.init` 是进程级单例，这里与其它 parse 测试共用同一份 wasm 运行时。
  real = await initSyntax(REPO_ROOT);
});

test.after(() => {
  real.dispose();
});

/**
 * 把真实 handle 包一层：`parse` 仍走真实 tree-sitter，只是返回的 Tree 被替换成
 * 「`rootNode` 转发 + `delete()` 计数」的包装。计数只加在 `delete()` 上，
 * 不碰 `rootNode`，因此定位行为与生产路径完全一致。
 */
function countingHandle(
  opts: { throwOnRoot?: boolean } = {},
): { handle: SyntaxHandle; deletes: () => number } {
  let count = 0;
  const handle: SyntaxHandle = {
    parse(source: string, relPath: string) {
      const tree = real.parse(source, relPath);
      if (tree === null) return null;
      if (opts.throwOnRoot === true) {
        // 模拟「tree 已拿到、处理途中抛异常」：`extractSymbol` 第一步就是取 rootNode，
        // 异常必须由 finally 兜住，否则这条路径天然泄漏。
        return {
          get rootNode(): never {
            throw new Error('boom: rootNode 读取失败');
          },
          delete() {
            count += 1;
            tree.delete();
          },
        } as unknown as NonNullable<ReturnType<SyntaxHandle['parse']>>;
      }
      return {
        get rootNode() {
          return tree.rootNode;
        },
        delete() {
          count += 1;
          tree.delete();
        },
      } as unknown as NonNullable<ReturnType<SyntaxHandle['parse']>>;
    },
    dispose() {},
  };
  return { handle, deletes: () => count };
}

/** 一行能定位到 `compute` 函数体的源码。 */
const CPP_SOURCE = `int compute(int a, int b)
{
    return a + b;
}
`;

/** 第 2 行是 `{`，会定位到 compute；第 1 行是签名行也命中。 */
const HIT_LINE = 2;
/** 注释行：`findSymbolAt` 返回 null 的路径。 */
const COMMENT_SOURCE = `// 只有一行注释，没有任何符号\n`;

test('extractSymbol: 正常返回路径 delete 恰好一次', () => {
  const { handle, deletes } = countingHandle();
  const ctx = extractSymbol(CPP_SOURCE, 'sample.cpp', HIT_LINE, { detail: 'brief', syntax: handle });
  assert.equal(ctx?.name, 'compute', '前置条件：这一行确实定位到了符号');
  assert.equal(deletes(), 1);
});

test('extractSymbol: findSymbolAt 返回 null 的路径 delete 恰好一次', () => {
  const { handle, deletes } = countingHandle();
  const ctx = extractSymbol(COMMENT_SOURCE, 'sample.cpp', 1, { detail: 'brief', syntax: handle });
  assert.equal(ctx, null, '前置条件：注释行不产生符号');
  assert.equal(deletes(), 1);
});

test('extractSymbol: 处理途中抛异常时 delete 恰好一次', () => {
  const { handle, deletes } = countingHandle({ throwOnRoot: true });
  assert.throws(
    () => extractSymbol(CPP_SOURCE, 'sample.cpp', HIT_LINE, { detail: 'brief', syntax: handle }),
    /boom/,
  );
  assert.equal(deletes(), 1);
});

test('extractSymbol: ArkTS(.ets) 分支 delete 恰好一次', () => {
  const { handle, deletes } = countingHandle();
  // `.ets` 用 TypeScript grammar 解析，tree 非 null，ArkTS 分支同样必须释放。
  const ctx = extractSymbol('@Entry\nstruct Index {\n  build() {\n    Row() {}\n  }\n}\n',
    'Index.ets', 2, { detail: 'brief', syntax: handle });
  assert.notEqual(ctx, null, '前置条件：ArkTS 分支确有输出');
  assert.equal(deletes(), 1);
});

test('extractSymbol: 不支持的扩展名（tree === null）不会误 delete', () => {
  const { handle, deletes } = countingHandle();
  const ctx = extractSymbol(CPP_SOURCE, 'notes.txt', 1, { detail: 'brief', syntax: handle });
  assert.equal(ctx, null);
  assert.equal(deletes(), 0, 'parse 返回 null 时没有 tree 可释放');
});
