/**
 * `extractSymbol` 的 **ArkTS 接线**测试（`src/core/parse/extract.ts` 的
 * `langFromPath(relPath) === 'ets'` 分支 → `extractArktsContext`）。
 *
 * 为什么必须单独一个文件：现有的 `parse/arkts.test.ts` 只测 `arkts.ts` 自己的三个
 * 导出函数，**从不经过 `extractSymbol`**；所以「`.ets` 到底走没走 ArkTS 路径」这件事
 * 在接线之前是没有任何测试覆盖的——分支写错、TypeScript 的 type stripping 也不报，
 * 会一路假绿到运行期。本文件只从 `extractSymbol` 的公开入口进，测的就是那一步分派。
 *
 * 两种 `syntax`：
 * 1. **真实 tree-sitter**（`initSyntax`）：验证 `.ets` 真的被解析、AST 可用时的字段；
 *    `.ts` 在真实解析下会命中 C++ 家族的 TS 分支——注意本仓库的 `cpp.ts` 对
 *    `program` 根节点已有 TS 家族分派，所以「`.ts` 不走 ArkTS」的**决定性证据**不是
 *    “结果为 null”，而是「`degraded` 的形状与 ArkTS 分支不同」（ArkTS 分支恒带
 *    「尽力而为」note、且 `callers` 缺席；C++ 分支是 `callers: 'deferred'`、notes 为空）。
 * 2. **注入的假 syntax**（`parse: () => null`）：`tree === null` 时 `.ets` 仍要进
 *    ArkTS 降级档（04 §5.8 最后一档），而 `.ts` 必须直接返回 `null`（C++ 路径的
 *    `tree === null` 早退），两者行为必须不同。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { extractSymbol } from '../../src/core/parse/extract.ts';
import { initSyntax } from '../../src/core/parse/treesitter.ts';
import type { SyntaxHandle } from '../../src/core/parse/treesitter.ts';
import type { SymbolContext } from '../../src/core/types.ts';

const REPO_ROOT = process.cwd();
let syntax: SyntaxHandle;

test.before(async () => {
  syntax = await initSyntax(REPO_ROOT);
});

test.after(() => {
  syntax.dispose();
});

/** 只满足 `SyntaxHandle` 的桩：`parse` 恒返回 null，模拟 grammar 不可用（04 §5.8 L4）。 */
const NULL_SYNTAX: SyntaxHandle = {
  parse: () => null,
  dispose: () => {},
};

/**
 * 最小 `.ets` 语料（12 行）：`@Component struct` + `@State` 成员 + 一个普通方法 +
 * `build()`。`struct` 是 ArkTS 特有写法，TS grammar 不认识它（实测落入 ERROR 子树），
 * 所以这份语料的符号来自**文本兜底**而非 AST —— 正好覆盖 `degraded.index !== 'ok'`。
 *
 * 行号（1-based）：1 是块注释开头，2 是注释正文，3 是注释结尾，4 `@Entry`，
 * 5 `@Component`，6 `struct Counter {`，7 `@State count`，8 空行，
 * 9 `increment(step: number): void {`，10 方法体语句，11 方法闭合，12 struct 闭合。
 */
const STRUCT_SOURCE = `/**
 * 计数器组件：演示 @State 与 build()。
 */
@Entry
@Component
struct Counter {
  @State count: number = 0

  increment(step: number): void {
    this.count += step
  }
}
`;

/**
 * 纯 TypeScript 语料（不依赖 ArkTS 写法）：类 + 方法。这份语料 TS grammar 能**正常
 * 解析**（`hasError === false`），所以可以用它区分「ArkTS 分支（恒带尽力而为 note）」
 * 与「C++/TS 家族分支（`callers: 'deferred'`、notes 为空）」——不受 `struct` 的
 * ERROR 子树干扰。
 */
const CLASS_SOURCE = `export class Calc {
  private total: number = 0;

  add(n: number): number {
    this.total += n;
    return this.total;
  }
}
`;

/** `SymbolContext` 的 17 个字段（`types.ts` 第 155–190 行；不含契约外的 bodyHash / symbolKey）。 */
const SYMBOL_CONTEXT_KEYS: readonly (keyof SymbolContext)[] = [
  'name',
  'kind',
  'signature',
  'relPath',
  'moduleRole',
  'enclosingContext',
  'codeBody',
  'relatedConstants',
  'callers',
  'callees',
  'siblingSymbols',
  'fileHeaderComment',
  'referencedTypes',
  'declFile',
  'alternatives',
  'confidence',
  'degraded',
];

// ===========================================================================
// 1. `.ets` 正常路径（真实 tree-sitter）
// ===========================================================================

test('`.ets`：struct 内方法经文本兜底抽到 SymbolContext，17 个字段齐全', () => {
  const ctx = extractSymbol(STRUCT_SOURCE, 'pages/Counter.ets', 9, {
    detail: 'full',
    syntax,
  });
  assert.notEqual(ctx, null, '`.ets` 必须走 ArkTS 分支并返回上下文');
  if (ctx === null) return;

  // 字段集合：不能多（17 个）也不能少。
  assert.deepEqual(
    Object.keys(ctx).sort(),
    [...SYMBOL_CONTEXT_KEYS].sort(),
    'SymbolContext 必须恰好是契约的 17 个字段',
  );

  assert.equal(ctx.name, 'increment');
  assert.equal(ctx.kind, 'method');
  assert.equal(ctx.relPath, 'pages/Counter.ets');
  assert.equal(ctx.signature, 'increment(step: number): void');
  // enclosingContext 是 qual_name 去掉自身；struct 成员的外层是 `Counter`。
  assert.equal(ctx.enclosingContext, 'Counter');
  // 方法体：tree-sitter 给的是节点文本（ArkTS 不做四档截断，见 extractArktsContext 的说明）。
  assert.ok((ctx.codeBody ?? '').includes('this.count += step'), 'codeBody 应是方法体原文');
  // 文件头注释：与 C++ 路径共用 `fileHeaderComment()`，前 15 行的连续注释块。
  assert.equal(ctx.fileHeaderComment, '计数器组件：演示 @State 与 build()。');
});

test('`.ets`：callers/callees 是 null（不是 []），degraded 里也没有 callers 键', () => {
  const ctx = extractSymbol(STRUCT_SOURCE, 'pages/Counter.ets', 9, {
    detail: 'brief',
    syntax,
  });
  assert.notEqual(ctx, null);
  if (ctx === null) return;

  // `null` = 没查成；`[]` = 查过确实没有。ArkTS 的 L3 是「置灰、没查」，所以必须是 null。
  assert.equal(ctx.callers, null, 'ArkTS 不查调用关系，callers 必须是 null 而不是 []');
  assert.equal(ctx.callees, null, 'callees 同上');

  // `Degraded.callers` 的合法取值域是 'ok'|'failed'|'l1'|'deferred'，**没有 'disabled'**；
  // arkts.ts 的 'disabled' 是它自己的形状，接线层必须把它丢掉，改用 notes 承载置灰语义。
  assert.equal(
    ctx.degraded?.callers,
    undefined,
    "degraded.callers 必须是 undefined（不是 'disabled'，那个值不在 Degraded 的取值域里）",
  );
  // 置灰语义由 note 承载（01 §6.5 的固定措辞）。
  assert.ok(
    ctx.degraded?.notes.some((n) => n.includes('当前语言暂不支持调用关系')),
    `degraded.notes 必须含 L3 置灰说明，实际：${JSON.stringify(ctx.degraded?.notes)}`,
  );
});

test('`.ets`：notes 含「尽力而为」标注（04 §5.1）', () => {
  const ctx = extractSymbol(STRUCT_SOURCE, 'pages/Counter.ets', 9, {
    detail: 'brief',
    syntax,
  });
  assert.notEqual(ctx, null);
  if (ctx === null) return;
  // 05 §M5 明写的固定措辞；`NOTE_BEST_EFFORT` 未导出，按子串断言（不为测试改导出面）。
  assert.ok(
    ctx.degraded?.notes.some((n) => n.includes('尽力而为')),
    `degraded.notes 必须含尽力而为标注，实际：${JSON.stringify(ctx.degraded?.notes)}`,
  );
  assert.equal(ctx.degraded?.index, 'missing', 'struct 走文本兜底：AST 没有命中该符号');
  assert.equal(ctx.confidence, 'low', '文本兜底的符号置信度必须是 low');
});

test('`.ets`：kind 落在 SymbolKind 的 13 个标签内', () => {
  const allowed = new Set([
    'function', 'method', 'class', 'struct', 'union', 'enum',
    'enumerator', 'macro', 'constant', 'typedef', 'field', 'namespace', 'unknown',
  ]);
  // 逐个符号都验一遍：struct 本身、字段、方法。
  const lines: Array<[number, string]> = [
    [6, 'Counter'],
    [7, 'count'],
    [9, 'increment'],
  ];
  for (const [line, name] of lines) {
    const ctx = extractSymbol(STRUCT_SOURCE, 'pages/Counter.ets', line, {
      detail: 'brief',
      syntax,
    });
    assert.notEqual(ctx, null, `第 ${line} 行应能取到符号`);
    if (ctx === null) continue;
    assert.equal(ctx.name, name);
    assert.ok(
      allowed.has(ctx.kind),
      `kind「${ctx.kind}」必须在 SymbolKind 的 13 个标签内（不许断言绕过）`,
    );
  }
});

test('`.ets`：类上的 AST 路径（TS grammar 能解析的写法）index=ok、confidence=high', () => {
  const ctx = extractSymbol(CLASS_SOURCE, 'Calc.ets', 4, { detail: 'full', syntax });
  assert.notEqual(ctx, null);
  if (ctx === null) return;
  assert.equal(ctx.name, 'add');
  assert.equal(ctx.kind, 'method');
  assert.equal(ctx.enclosingContext, 'Calc');
  assert.equal(ctx.degraded?.index, 'ok', 'AST 命中时 index 必须是 ok');
  assert.equal(ctx.confidence, 'high');
  // ArkTS 分支的降级说明恒有尽力而为 + 置灰两句，但不应有「struct 文本兜底」。
  assert.ok(ctx.degraded?.notes.some((n) => n.includes('尽力而为')));
  assert.equal(
    ctx.degraded?.notes.some((n) => n.includes('`struct` 关键字不被 TS grammar 识别')),
    false,
    'AST 命中的符号不该带 struct 文本兜底说明',
  );
});

test('`.ets`：顶层符号的 enclosingContext 填「全局」', () => {
  const ctx = extractSymbol(CLASS_SOURCE, 'Calc.ets', 1, { detail: 'brief', syntax });
  assert.notEqual(ctx, null);
  if (ctx === null) return;
  assert.equal(ctx.name, 'Calc');
  assert.equal(ctx.enclosingContext, '全局', 'qualName 为 null 时必须填「全局」，不能是空串');
});

// ===========================================================================
// 2. `.ets` + grammar 不可用（`tree === null`）：仍进 ArkTS 降级档，不抛错
// ===========================================================================

function extractArktsNoThrow(...args: Parameters<typeof extractSymbol>): SymbolContext | null {
  // 单独包一层而不是在 `assert.doesNotThrow` 的回调里赋值：回调里的赋值不会被 TS
  // 的控制流分析看见，`ctx` 会被窄化成 `null` 导致后续字段访问报 `never`。
  return extractSymbol(...args);
}

test('`.ets` + parse 返回 null：不抛错，走文本兜底，index=missing / confidence=low', () => {
  const ctx = extractArktsNoThrow(STRUCT_SOURCE, 'pages/Counter.ets', 9, {
    detail: 'brief',
    syntax: NULL_SYNTAX,
  });
  assert.doesNotThrow(() => extractArktsNoThrow(STRUCT_SOURCE, 'pages/Counter.ets', 9, {
    detail: 'brief',
    syntax: NULL_SYNTAX,
  }), '`.ets` 在 grammar 不可用时必须降级而不是抛异常');
  assert.notEqual(ctx, null, '语法不可用也要给出文本兜底的名字（04 §5.8 L4）');
  if (ctx === null) return;

  assert.equal(ctx.name, 'increment');
  assert.equal(ctx.kind, 'method');
  assert.equal(ctx.relPath, 'pages/Counter.ets');
  assert.equal(ctx.degraded?.index, 'missing');
  assert.equal(ctx.confidence, 'low');
  // 语法不可用档的固定说明。
  assert.ok(
    ctx.degraded?.notes.some((n) => n.includes('仅能按文本识别符号名')),
    `degraded.notes 必须含「仅能按文本识别符号名」，实际：${JSON.stringify(ctx.degraded?.notes)}`,
  );
  // 文本兜底时 body 仍来自文本层的花括号配对。
  assert.ok((ctx.codeBody ?? '').includes('this.count += step'));
});

test('`.ets` + parse 返回 null：没有 struct 时文本层取不到符号，返回 null（不猜）', () => {
  // 文本兜底层只认 `struct` 与它的成员；没有 struct 的源码必然取不到符号。
  // 这条钉的是「取不到就给 null，不用别的名字顶上」。
  const ctx = extractSymbol('// 只有注释\nconst a = 1\n', 'A.ets', 1, {
    detail: 'brief',
    syntax: NULL_SYNTAX,
  });
  assert.equal(ctx, null, '文本层取不到具名符号时必须返回 null，不能用最近的名字顶上');
});

test('组件装饰器归属具名 struct，空白与注释不改变归属或声明签名', () => {
  const source = ['@Entry', '// component', '', '@Component', 'struct Counter {', '}'].join('\n');
  for (const parser of [syntax, NULL_SYNTAX]) {
    for (const line of [1, 4, 5]) {
      const ctx = extractSymbol(source, 'pages/Counter.ets', line, { detail: 'brief', syntax: parser });
      assert.equal(ctx?.name, 'Counter');
      assert.equal(ctx?.kind, 'struct');
      assert.equal(ctx?.signature, 'struct Counter {');
    }
  }
});

test('具名导出与默认导出组件可从装饰器、声明和 build 方法定位', () => {
  for (const declaration of ['export struct NavigationBar', 'export default struct NavigationBar']) {
    const source = ['@Component', declaration + ' {', '  build() {', '    Column() {}', '  }', '}'].join('\n');
    for (const parser of [syntax, NULL_SYNTAX]) {
      for (const line of [1, 2]) {
        const ctx = extractSymbol(source, 'NavigationBar.ets', line, { detail: 'brief', syntax: parser });
        assert.equal(ctx?.name, 'NavigationBar');
        assert.equal(ctx?.kind, 'struct');
        assert.equal(ctx?.signature, declaration + ' {');
      }
      const member = extractSymbol(source, 'NavigationBar.ets', 3, { detail: 'brief', syntax: parser });
      assert.equal(member?.name, 'build');
      assert.equal(member?.enclosingContext, 'NavigationBar');
    }
  }
});

test('缺少明确被装饰的声明时不借用下一个具名符号', () => {
  for (const source of ['???\nfunction unrelated() {}', '@Entry\nconst separate = 1;\nstruct Other {}',
    '@Entry\n"separate"\nstruct Other {}', '@Component']) {
    for (const parser of [syntax, NULL_SYNTAX]) {
      assert.equal(extractSymbol(source, 'pages/Counter.ets', 1, { detail: 'brief', syntax: parser }), null);
    }
  }
});

// ===========================================================================
// 3. `.ts` 不进 ArkTS 分支
// ===========================================================================

test('`.ts` + parse 返回 null：走 C++ 路径早退，返回 null（证明没被 ArkTS 分派吃掉）', () => {
  // 这是最关键的一条：同一份**含 struct 的**源码、同一个空语法，`.ets` 返回文本兜底
  // 上下文，`.ts` 必须返回 null。两者行为不同 = 分派确实按扩展名走了。
  //
  // 必须用 STRUCT_SOURCE（而不是 CLASS_SOURCE）：文本兜底层只认 `struct` 与其成员，
  // 拿一个纯 `class` 去测，两条分支都会返回 null，区分不出「分派生效」与「都没找到」。
  const etsCtx = extractSymbol(STRUCT_SOURCE, 'Counter.ets', 9, {
    detail: 'brief',
    syntax: NULL_SYNTAX,
  });
  const tsCtx = extractSymbol(STRUCT_SOURCE, 'Counter.ts', 9, {
    detail: 'brief',
    syntax: NULL_SYNTAX,
  });
  assert.notEqual(etsCtx, null, '`.ets` 在语法不可用时仍降级出结果');
  assert.equal(tsCtx, null, '`.ts` 在语法不可用时走 C++ 路径的 tree === null 早退，返回 null');
});

test('`.ts` + 真实解析：走 C++/TS 家族分支，degraded 形状与 ArkTS 分支不同', () => {
  const tsCtx = extractSymbol(CLASS_SOURCE, 'Calc.ts', 4, { detail: 'brief', syntax });
  const etsCtx = extractSymbol(CLASS_SOURCE, 'Calc.ets', 4, { detail: 'brief', syntax });
  assert.notEqual(tsCtx, null);
  assert.notEqual(etsCtx, null);
  if (tsCtx === null || etsCtx === null) return;

  // 两者都能定位到 `add`（cpp.ts 对 `program` 根节点有 TS 家族分派），**但降级形状不同**：
  // C++ 路径恒 `callers: 'deferred'`，ArkTS 路径没有这个键。
  assert.equal(tsCtx.degraded?.callers, 'deferred', '.ts 走 C++ 路径：callers 恒 deferred');
  assert.equal(etsCtx.degraded?.callers, undefined, '.ets 走 ArkTS 路径：没有 callers 键');
  // ArkTS 分支恒带「尽力而为」；C++ 分支没有这条 note。
  assert.equal(
    tsCtx.degraded?.notes.some((n) => n.includes('尽力而为')),
    false,
    '.ts 走 C++ 路径，不该带 ArkTS 的尽力而为标注',
  );
  assert.equal(
    etsCtx.degraded?.notes.some((n) => n.includes('尽力而为')),
    true,
    '.ets 走 ArkTS 路径，必须带尽力而为标注',
  );
});

// ===========================================================================
// 4. 语言不支持：`.foo` 两边都不进 ArkTS，返回 null
// ===========================================================================

test('`.foo`：`langFromPath` 返回 null，不进 ArkTS 分支，返回 null', () => {
  assert.equal(
    extractSymbol(CLASS_SOURCE, 'Calc.foo', 4, { detail: 'brief', syntax }),
    null,
    '不支持的扩展名必须返回 null（parse 也返回 null）',
  );
  assert.equal(
    extractSymbol(CLASS_SOURCE, 'Calc.foo', 4, { detail: 'brief', syntax: NULL_SYNTAX }),
    null,
  );
});
