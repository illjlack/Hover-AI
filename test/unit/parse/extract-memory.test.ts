/**
 * `extractSymbol` 的**真实内存回归**测试（不是桩计数）。
 *
 * ## 为什么要真实内存断言
 *
 * `extract-tree-dispose.test.ts` 数的是 `delete()` 调用次数，它能证明「代码走到了
 * 释放点」，但证明不了「释放点真的把 wasm 堆归还了」——例如把 `delete()` 写在
 * 包装对象上、或调用成别的同名方法，计数照样对、内存照样漏。本文件直接盯
 * `process.memoryUsage().external`（tree-sitter 的 `Tree` 分配在这块堆外内存上，
 * GC 看不见它），跑 N 次定位看它涨不涨。
 *
 * ## 阈值依据（修前实测，同一台机器）
 *
 * 用本文件 `makeSource(300)` 的合成源码（300 行、每行一个 `struct` + 方法体）：
 * - 修前：每轮泄漏约 1MB，300 轮 external 从 46.0MB 涨到 355.1MB（**+309MB**）；
 *   外推到本用例的 400 轮约 **+400MB**。
 * - 修后：400 / 1,500 轮 external 稳定在 44MB 上下，波动 < 2MB（且方向为负）。
 * 阈值取 **50MB**：修后一两个数量级的余量，修前必然爆掉（两条用例都在本机实测过，
 * 见交付报告）。50MB 不是「随便定的宽松值」——它是「零泄漏 + 一次 wasm 堆扩容」的
 * 上限，比修后实测的 2MB 波动大一个数量级，又远小于修前的 400MB。
 *
 * ## 为什么不拿 L2 的真实大文件
 *
 * 单测不应依赖 `/home/developer/L2/`（只读外部环境，CI 上不存在）。合成源码
 * 同样每轮产生一棵完整 Tree，泄漏量与行数正相关，证明力相同而可移植。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { extractSymbol } from '../../../src/core/parse/extract.ts';
import { initSyntax } from '../../../src/core/parse/treesitter.ts';
import type { SyntaxHandle } from '../../../src/core/parse/treesitter.ts';

const REPO_ROOT = process.cwd();
let syntax: SyntaxHandle;

test.before(async () => {
  // `Parser.init` 是进程级单例；与其它 parse 测试共用同一份 wasm 运行时即可。
  syntax = await initSyntax(REPO_ROOT);
});

test.after(() => {
  syntax.dispose();
});

/** 300 行合成 C++：每行一个带方法体的 `struct`，保证每轮都解析出符号。 */
function makeSource(lines: number): string {
  const out: string[] = [];
  for (let i = 0; i < lines; i += 1) {
    out.push(`struct S${i} { int a${i}; double b${i}; void f${i}(int x) { a${i} = x; } };`);
  }
  return `${out.join('\n')}\n`;
}

/** 本用例的迭代次数与阈值（依据见文件头）。 */
const ITERATIONS = 400;
const MAX_GROWTH_MB = 50;

function externalMb(): number {
  return process.memoryUsage().external / 1048576;
}

test('extractSymbol: 反复调用后 wasm 堆外内存不持续增长（真实内存回归）', () => {
  const source = makeSource(300);
  const relPath = 'synthetic.h';

  // 预热：让 wasm 堆、解析器与 V8 的 external 统计先稳定下来，再取基线。
  // 不预热的话第一次解析自身就会扩一次堆，基线偏低会虚增「增长」。
  for (let i = 0; i < 20; i += 1) {
    extractSymbol(source, relPath, 1, { detail: 'brief', syntax });
  }
  const before = externalMb();

  for (let i = 0; i < ITERATIONS; i += 1) {
    const line = 1 + (i % 300);
    const ctx = extractSymbol(source, relPath, line, { detail: 'brief', syntax });
    // 杀一个高频假绿：如果定位没命中，每轮都没真正建出「被使用的」树，内存自然不涨。
    assert.notEqual(ctx, null, `第 ${i} 轮在第 ${line} 行没有定位到符号，本用例失去意义`);
  }

  const growth = externalMb() - before;
  assert.ok(
    growth < MAX_GROWTH_MB,
    `external 增长 ${growth.toFixed(1)}MB，超过阈值 ${MAX_GROWTH_MB}MB：` +
      'Tree 很可能没有释放（修前此值约 +400MB）',
  );
});
