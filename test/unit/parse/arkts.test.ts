/**
 * `src/core/parse/arkts.ts` 的单元测试（04 §5.8 的 tree-sitter 档）。
 *
 * 两个原则：
 * 1. **用真实 wasm 解析，不 mock。** 这一层的全部难点都是「TS grammar 怎么看待 ArkTS
 *    特有语法」（`struct` 不认识、`build()` 不是方法、`Row() {}` 会被当成
 *    `method_definition`），mock 掉解析就什么都测不出来。
 * 2. **fixture 直接写在文件里。** 不新增 fixture 文件：测试自包含，改的时候一处改完。
 *
 * 其中「`struct` 被 TS grammar 怎么解析」这条是**实证断言**：断言的是本文件注释里
 * 贴出的那份真实 S-expression 的结论（`hasError === true`、没有 `struct` 节点、
 * 只能落到文本兜底），不是我猜的行为。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { initSyntax } from '../../../src/core/parse/treesitter.ts';
import type { SyntaxHandle } from '../../../src/core/parse/treesitter.ts';
import {
  arktsLangFromPath,
  extractArktsSymbol,
  findArktsSymbolAt,
  findArktsSymbolByName,
  toArktsContextShape,
} from '../../../src/core/parse/arkts.ts';

const REPO_ROOT = process.cwd();
let syntax: SyntaxHandle;

test.before(async () => {
  // 测试路径走 node_modules 回退（`usedFallback === true`），不需要先 `npm run build`。
  syntax = await initSyntax(REPO_ROOT);
});

test.after(() => {
  syntax.dispose();
});

/** 解析一段内联源码；`relPath` 决定走哪份 grammar（`.ets` / `.ts` 都是 typescript）。 */
function parse(source: string, relPath: string) {
  const tree = syntax.parse(source, relPath);
  assert.notEqual(tree, null, `应能解析 ${relPath}`);
  if (tree === null) throw new Error('unreachable');
  return tree;
}

function at(source: string, relPath: string, line: number) {
  return findArktsSymbolAt(parse(source, relPath).rootNode, source, line);
}

function byName(source: string, relPath: string, name: string) {
  return findArktsSymbolByName(parse(source, relPath).rootNode, source, name);
}

// ===========================================================================
// fixture 1：`@Component struct` + `@State` 成员 + `build()`（ArkTS 特有写法）
// ===========================================================================

const STRUCT_SAMPLE = `@Entry
@Component
struct Hello {
  @State message: string = 'Hello'
  @Prop count: number

  build() {
    Row() {
      Text(this.message)
    }.width(100)
  }

  @Builder
  header(t: string) {
    Text(t)
  }
}
`;

// ---------------------------------------------------------------------------
// 1. `struct` 的实证：TS grammar 不认识它
// ---------------------------------------------------------------------------

/**
 * **实测的 S-expression 原文**（tree-sitter-typescript@0.23.2）：
 *
 * ```text
 * (program (ERROR decorator: (decorator (identifier)) decorator: (decorator (identifier))
 *     (ERROR (identifier) (identifier)) decorator: (decorator (identifier)))
 *   (labeled_statement label: (statement_identifier)
 *     body: (expression_statement (assignment_expression left: (identifier) right: (string …))))
 *   (ERROR decorator: (decorator (identifier)))
 *   (labeled_statement label: (statement_identifier) body: (expression_statement (identifier)))
 *   (expression_statement (call_expression function: (identifier) arguments: (arguments)) (MISSING ";"))
 *   (expression_statement (call_expression function: (member_expression
 *       object: (object (method_definition name: (property_identifier) …)) …)))
 *   (ERROR decorator: (decorator (identifier)) (identifier) (parenthesized_expression …))
 *   (expression_statement (call_expression function: (identifier) arguments: (arguments (identifier))))
 *   (ERROR))
 * ```
 *
 * 读法：装饰器还认得（`decorator`），但 `struct Hello {` 被收进一个 `ERROR`，
 * 退化成两个并排的 `identifier`；`message: string = …` 被当成 `labeled_statement`
 * （`message:` 是 label）；`build()` 是 `call_expression`，紧跟其后的 `{ … }` 是
 * 另一个 `expression_statement(object(…))`。**`struct` 与成员属性全部不成符号。**
 */
test('实证：`@Component struct` 在 TS grammar 下 hasError，且不存在 struct 节点', () => {
  const tree = parse(STRUCT_SAMPLE, 'Hello.ets');
  assert.equal(tree.rootNode.type, 'program');
  // 这是本用例最重要的断言：整段结构不被认识。
  assert.equal(tree.rootNode.hasError, true);
  // 没有 `struct_declaration` / `struct` 任何形态的节点。
  const sexp = tree.rootNode.toString();
  assert.equal(sexp.includes('struct_declaration'), false);
  // 类体也不存在：`struct Hello {` 的 `{` 没有变成 `class_body`。
  assert.equal(sexp.includes('class_body'), false);
  // `build()` 在 AST 里是调用表达式，不是方法定义。
  assert.equal(sexp.includes('expression_statement (call_expression function: (identifier)'), true);
});

test('实证：AST 在这一段上取不到符号，结果全部来自文本兜底（nodeType 以 text: 开头）', () => {
  const tree = parse(STRUCT_SAMPLE, 'Hello.ets');
  // 第 3 行是 `struct Hello {`：AST 的 ERROR 子树里没有任何可具名节点。
  const raw = findArktsSymbolAt(tree.rootNode, STRUCT_SAMPLE, 3);
  assert.notEqual(raw, null);
  assert.equal(raw?.name, 'Hello');
  assert.equal(raw?.kindTag, 'struct');
  // `text:` 前缀是本模块「未经 grammar」的标记。
  assert.equal(raw?.nodeType, 'text:struct');
});

test('struct 本身：区间覆盖整段，装饰器按出现顺序抽出', () => {
  const raw = byName(STRUCT_SAMPLE, 'Hello.ets', 'Hello');
  assert.notEqual(raw, null);
  assert.equal(raw?.kindTag, 'struct');
  assert.equal(raw?.startLine, 3);
  assert.equal(raw?.endLine, 17);
  assert.deepEqual(raw?.decorators, ['Entry', 'Component']);
  assert.equal(raw?.enclosing, null);
  assert.equal(raw?.body, null);
  assert.equal(raw?.hasTypeAnnotation, false);
});

test('struct 成员：@State / @Prop 属性各自成符号，enclosing 是 struct 名', () => {
  const msg = at(STRUCT_SAMPLE, 'Hello.ets', 4);
  assert.equal(msg?.name, 'message');
  assert.equal(msg?.kindTag, 'property');
  assert.equal(msg?.enclosing, 'Hello');
  assert.deepEqual(msg?.decorators, ['State']);
  assert.equal(msg?.hasTypeAnnotation, true);

  const count = at(STRUCT_SAMPLE, 'Hello.ets', 5);
  assert.equal(count?.name, 'count');
  assert.equal(count?.kindTag, 'property');
  assert.deepEqual(count?.decorators, ['Prop']);
});

test('build()：kindTag 为 method，enclosing 是 struct 名，body 覆盖到方法体', () => {
  // 第 7 行是 `build() {`，第 11 行是它的 `}`。
  const raw = at(STRUCT_SAMPLE, 'Hello.ets', 7);
  assert.notEqual(raw, null);
  assert.equal(raw?.name, 'build');
  assert.equal(raw?.kindTag, 'method');
  assert.equal(raw?.enclosing, 'Hello');
  assert.equal(raw?.startLine, 7);
  assert.equal(raw?.endLine, 11);
  // 方法体是从 `{` 之后到 `}` 之前的原始文本。
  assert.match(raw?.body ?? '', /Row\(\)/);
  assert.match(raw?.body ?? '', /\.width\(100\)/);
});

test('@Builder 修饰的方法：kindTag 是 method（不是 function），装饰器被抽出', () => {
  const raw = at(STRUCT_SAMPLE, 'Hello.ets', 14);
  assert.notEqual(raw, null);
  assert.equal(raw?.name, 'header');
  assert.equal(raw?.kindTag, 'method');
  assert.deepEqual(raw?.decorators, ['Builder']);
  assert.equal(raw?.enclosing, 'Hello');
  // 文本兜底的签名保留参数的类型标注。
  assert.match(raw?.signature ?? '', /header\(t: string\)/);
  assert.equal(raw?.hasTypeAnnotation, true);
});

test('ArkUI DSL 链式调用不出现在任何结果里（Row / Text / width 都不是符号）', () => {
  // 三个名字在 AST 里都可能被认识成别的东西，在文本层也会因为深度 ≥ 2 被排除。
  for (const name of ['Row', 'Text', 'width']) {
    assert.equal(byName(STRUCT_SAMPLE, 'Hello.ets', name), null, `${name} 不应成为符号`);
  }
  // 逐行验证：第 8–10 行（Row / Text / .width）必须落在 build() 上，而不是别的符号。
  for (const line of [8, 9, 10]) {
    const raw = at(STRUCT_SAMPLE, 'Hello.ets', line);
    assert.equal(raw?.name, 'build', `第 ${line} 行应落在 build 上`);
  }
});

// ===========================================================================
// fixture 2：`export default class` + 方法 + 字段
// ===========================================================================

const CLASS_SAMPLE = `export default class Foo extends Bar {
  private x: number = 1;

  @Builder
  buildCard() {
    Text('x')
  }

  async run(a: string): Promise<void> {
    await go();
  }
}
`;

test('export default class：kindTag 为 class，签名含 export default 且剥掉装饰器', () => {
  const raw = at(CLASS_SAMPLE, 'Foo.ts', 1);
  assert.notEqual(raw, null);
  assert.equal(raw?.name, 'Foo');
  assert.equal(raw?.kindTag, 'class');
  // 这里是 AST 路径，nodeType 是真实 grammar 节点。
  assert.equal(raw?.nodeType, 'class_declaration');
  assert.equal(raw?.signature, 'export default class Foo extends Bar');
  // 类的 `{` 之前是签名，节点本身到第 12 行结束。
  assert.equal(raw?.endLine, 12);
});

test('类字段 private x: number = 1 判 property，hasTypeAnnotation 为 true', () => {
  const raw = at(CLASS_SAMPLE, 'Foo.ts', 2);
  assert.equal(raw?.name, 'x');
  assert.equal(raw?.kindTag, 'property');
  assert.equal(raw?.enclosing, 'Foo');
  assert.equal(raw?.hasTypeAnnotation, true);
});

test('@Builder 方法在 class 里同样是 method，装饰器取自已挂载的前导 decorator', () => {
  const raw = byName(CLASS_SAMPLE, 'Foo.ts', 'buildCard');
  assert.notEqual(raw, null);
  assert.equal(raw?.kindTag, 'method');
  assert.deepEqual(raw?.decorators, ['Builder']);
  assert.equal(raw?.enclosing, 'Foo');
  // 签名不含装饰器。
  assert.equal(raw?.signature, 'buildCard()');
});

test('async 方法：签名保留 async 与返回类型标注', () => {
  const raw = byName(CLASS_SAMPLE, 'Foo.ts', 'run');
  assert.notEqual(raw, null);
  assert.equal(raw?.kindTag, 'method');
  assert.equal(raw?.signature, 'async run(a: string): Promise<void>');
  assert.equal(raw?.hasTypeAnnotation, true);
});

test('类方法体内的 ArkUI 链式调用（Text("x")）不成为符号', () => {
  // 第 6 行在 buildCard 体内。
  const raw = at(CLASS_SAMPLE, 'Foo.ts', 6);
  assert.equal(raw?.name, 'buildCard');
});

// ===========================================================================
// fixture 3：interface
// ===========================================================================

const IFACE_SAMPLE = `export interface Person {
  name: string;
  age?: number;
  greet(msg: string): void;
}
`;

test('interface：kindTag 为 interface，方法签名判 method', () => {
  const iface = at(IFACE_SAMPLE, 'p.ts', 1);
  assert.equal(iface?.name, 'Person');
  assert.equal(iface?.kindTag, 'interface');
  assert.equal(iface?.nodeType, 'interface_declaration');

  const greet = at(IFACE_SAMPLE, 'p.ts', 4);
  assert.equal(greet?.name, 'greet');
  assert.equal(greet?.kindTag, 'method');
  assert.equal(greet?.enclosing, 'Person');
  assert.equal(greet?.body, null);
  assert.equal(greet?.signature, 'greet(msg: string): void');
});

test('interface 字段：kindTag 为 property，可选属性也带类型标注', () => {
  const name = at(IFACE_SAMPLE, 'p.ts', 2);
  assert.equal(name?.name, 'name');
  assert.equal(name?.kindTag, 'property');
  assert.equal(name?.hasTypeAnnotation, true);

  const age = at(IFACE_SAMPLE, 'p.ts', 3);
  assert.equal(age?.name, 'age');
  assert.match(age?.signature ?? '', /age\?: number/);
});

// ===========================================================================
// fixture 4：enum
// ===========================================================================

const ENUM_SAMPLE = `export enum Color { Red, Green = 2 }
`;

test('enum：kindTag 为 enum，签名含成员列表', () => {
  const raw = at(ENUM_SAMPLE, 'c.ts', 1);
  assert.equal(raw?.name, 'Color');
  assert.equal(raw?.kindTag, 'enum');
  assert.equal(raw?.nodeType, 'enum_declaration');
  assert.match(raw?.signature ?? '', /export enum Color/);
});

// ===========================================================================
// fixture 5：type 别名
// ===========================================================================

const TYPE_SAMPLE = `export type Pair<T> = [T, T];
`;

test('type 别名：kindTag 为 type-alias，签名取到节点末尾', () => {
  const raw = at(TYPE_SAMPLE, 't.ts', 1);
  assert.equal(raw?.name, 'Pair');
  assert.equal(raw?.kindTag, 'type-alias');
  assert.equal(raw?.nodeType, 'type_alias_declaration');
  assert.equal(raw?.signature, 'export type Pair<T> = [T, T];');
  assert.equal(raw?.body, null);
});

// ===========================================================================
// fixture 6：ArkUI DSL（`Row(){}.width()`）——不能被识别成方法
// ===========================================================================

const DSL_SAMPLE = `export class View {
  build() {
    Column() {
      Row() {
        Text('a')
      }.width(100)
    }.height(200)
  }
}

const config = {
  Row() {
    Text('b')
  }.width(5)
};
`;

test('DSL：`Row() {}.width(100)` 在任何一行都不产生符号', () => {
  for (const name of ['Row', 'Column', 'Text', 'width', 'height']) {
    assert.equal(byName(DSL_SAMPLE, 'view.ts', name), null, `${name} 不应成为符号`);
  }
});

test('DSL：`Row() {}` 会被 grammar 认成 method_definition（父节点 object），被本模块排除', () => {
  const tree = parse(DSL_SAMPLE, 'view.ts');
  const sexp = tree.rootNode.toString();
  // 实证：DSL 的 `Row` 确实是 `method_definition`，父节点是 `object`（对象字面量），
  // 不是 `class_body`——这就是排除它的唯一可靠判据。
  assert.equal(sexp.includes('object (method_definition'), true);
  // 在顶层对象字面量里（`const config = { Row() {} }`），悬停第 12 行应落到 `config`。
  const raw = at(DSL_SAMPLE, 'view.ts', 12);
  assert.equal(raw?.name, 'config');
  assert.equal(raw?.kindTag, 'const');
  // 类里的 DSL（第 4–7 行）落在 build() 上。
  for (const line of [4, 5, 6, 7]) {
    const cls = at(DSL_SAMPLE, 'view.ts', line);
    assert.equal(cls?.name, 'build', `第 ${line} 行应落在 build 上`);
  }
});

test('顶层 `const x = { Row(){} }`：签名在对象字面量的 `{` 前截断', () => {
  const raw = byName(DSL_SAMPLE, 'view.ts', 'config');
  assert.notEqual(raw, null);
  assert.equal(raw?.signature, 'const config =');
});

// ===========================================================================
// 嵌套：取最内层
// ===========================================================================

const NESTED_SAMPLE = `class Outer {
  run() {
    class Inner {
      leaf(): void {
        return;
      }
    }
    const local = 1;
  }
}
`;

test('嵌套类：多级嵌套取最内层（Inner.leaf 落在 leaf 上，不落到 run）', () => {
  const raw = at(NESTED_SAMPLE, 'n.ts', 5);
  assert.equal(raw?.name, 'leaf');
  assert.equal(raw?.kindTag, 'method');
  assert.equal(raw?.enclosing, 'Inner');
});

test('嵌套类本身：Inner 的 enclosing 是 Outer（逐级作用域）', () => {
  const raw = at(NESTED_SAMPLE, 'n.ts', 3);
  assert.equal(raw?.name, 'Inner');
  assert.equal(raw?.kindTag, 'class');
  assert.equal(raw?.enclosing, 'Outer');
});

test('局部变量不作符号：函数体里的 const local 落到所在方法 run', () => {
  const raw = at(NESTED_SAMPLE, 'n.ts', 8);
  assert.equal(raw?.name, 'run');
  assert.equal(raw?.kindTag, 'method');
});

// ===========================================================================
// findArktsSymbolByName：同名取顶层、再按 startLine 升序
// ===========================================================================

const DUPLICATE_SAMPLE = `function util(): void {}

class Holder {
  util(): void {}
}

function util2(): void {}
`;

test('findArktsSymbolByName：同名时优先顶层（enclosing 为 null 的那个）', () => {
  const raw = byName(DUPLICATE_SAMPLE, 'd.ts', 'util');
  assert.notEqual(raw, null);
  // 顶层函数的 startLine 是 1，类方法在 4；即使不按顶层优先，升序也会取到 1。
  // 这里显式断言 enclosing，锁住「优先顶层」这条规则。
  assert.equal(raw?.enclosing, null);
  assert.equal(raw?.startLine, 1);
});

test('findArktsSymbolByName：未命中返回 null，空名也返回 null', () => {
  assert.equal(byName(DUPLICATE_SAMPLE, 'd.ts', 'nope'), null);
  assert.equal(byName(DUPLICATE_SAMPLE, 'd.ts', ''), null);
});

// ===========================================================================
// arktsLangFromPath
// ===========================================================================

test('arktsLangFromPath：.ets → arkts，.ts/.tsx → typescript，其他 → null', () => {
  assert.equal(arktsLangFromPath('pages/Index.ets'), 'arkts');
  assert.equal(arktsLangFromPath('src/util.ts'), 'typescript');
  assert.equal(arktsLangFromPath('src/App.tsx'), 'typescript');
  // 大小写与路径分隔符都不影响。
  assert.equal(arktsLangFromPath('A/B.ETS'), 'arkts');
  assert.equal(arktsLangFromPath('a\\b.ets'), 'arkts');
  assert.equal(arktsLangFromPath('src/main.cpp'), null);
  assert.equal(arktsLangFromPath('Makefile'), null);
});

// ===========================================================================
// 降级声明
// ===========================================================================

test('降级：恒有「尽量而为」标注（05 §M5 的原文要求）', () => {
  const result = extractArktsSymbol(parse(CLASS_SAMPLE, 'Foo.ts').rootNode, CLASS_SAMPLE, 1);
  assert.equal(result.mode, 'tree-sitter');
  assert.equal(
    result.degradations.includes('ArkTS 支持为尽力而为，无符号服务（04 §5.1）'),
    true,
  );
});

test('降级：struct 文本兜底时说明「未经类型检查」', () => {
  const tree = parse(STRUCT_SAMPLE, 'Hello.ets');
  const result = extractArktsSymbol(tree.rootNode, STRUCT_SAMPLE, 3);
  assert.equal(result.symbol?.kindTag, 'struct');
  assert.equal(
    result.degradations.some((n) => n.includes('`struct` 关键字不被 TS grammar 识别')),
    true,
  );
});

test('降级：无类型标注且签名过短时，标注「签名由 AST 推断」', () => {
  const tree = parse(STRUCT_SAMPLE, 'Hello.ets');
  // build() 没有类型标注，签名就是 `build()`（7 字符 < 阈值 12）。
  const build = extractArktsSymbol(tree.rootNode, STRUCT_SAMPLE, 7);
  assert.equal(build.symbol?.name, 'build');
  assert.equal(
    build.degradations.some((n) => n.includes('签名由 AST 推断')),
    true,
  );
});

test('降级：有类型标注的符号不产生「签名由 AST 推断」', () => {
  const tree = parse(IFACE_SAMPLE, 'p.ts');
  const greet = extractArktsSymbol(tree.rootNode, IFACE_SAMPLE, 4);
  assert.equal(greet.symbol?.name, 'greet');
  assert.equal(greet.symbol?.hasTypeAnnotation, true);
  assert.equal(
    greet.degradations.some((n) => n.includes('签名由 AST 推断')),
    false,
  );
});

test('降级：tree-sitter 不可用（root 为 null）时 mode 为 none，并说明已到最后一档', () => {
  const result = extractArktsSymbol(null, STRUCT_SAMPLE, 7);
  assert.equal(result.mode, 'none');
  // 即使文本层还能给出名字，也只能记 none：mode 描述的是解析档位，不是「找到没找到」。
  assert.equal(result.symbol?.name, 'build');
  assert.equal(
    result.degradations.some((n) => n.includes('仅能按文本识别符号名')),
    true,
  );
});

test('降级：找不到符号时 symbol 为 null，degradations 仍非空', () => {
  const result = extractArktsSymbol(parse(CLASS_SAMPLE, 'Foo.ts').rootNode, CLASS_SAMPLE, 999);
  assert.equal(result.symbol, null);
  assert.equal(result.mode, 'tree-sitter');
  assert.equal(result.degradations.length >= 1, true);
});

// ===========================================================================
// toArktsContextShape：L3 恒置灰（01 §6.5）
// ===========================================================================

test('toArktsContextShape：callers 硬编码为 disabled，并带 01 §6.5 的说明', () => {
  const raw = byName(IFACE_SAMPLE, 'p.ts', 'greet');
  assert.notEqual(raw, null);
  if (raw === null) throw new Error('unreachable');

  const shape = toArktsContextShape(raw, 'src/p.ts');
  assert.equal(shape.name, 'greet');
  assert.equal(shape.languageId, 'arkts');
  assert.equal(shape.relPath, 'src/p.ts');
  // 02 §2.2 的 qual_name 含自身。
  assert.equal(shape.qualName, 'Person::greet');
  // 01 §6.5：调用链层置灰。
  assert.equal(shape.degraded.callers, 'disabled');
  assert.equal(
    shape.degraded.notes.includes('当前语言暂不支持调用关系（01 §6.5）'),
    true,
  );
});

test('toArktsContextShape：kind 映射到 SymbolKind 的取值域', () => {
  const cases: Array<[string, string, string]> = [
    ['greet', 'p.ts', 'method'],
    ['name', 'p.ts', 'field'],
  ];
  for (const [name, relPath, expected] of cases) {
    const raw = byName(IFACE_SAMPLE, relPath, name);
    assert.notEqual(raw, null);
    if (raw === null) throw new Error('unreachable');
    assert.equal(toArktsContextShape(raw, relPath).kind, expected);
  }
  // interface → class、type-alias → typedef、const → constant（02 §1.10 的取值域）。
  const iface = byName(IFACE_SAMPLE, 'p.ts', 'Person');
  assert.notEqual(iface, null);
  if (iface !== null) assert.equal(toArktsContextShape(iface, 'p.ts').kind, 'class');

  const alias = byName(TYPE_SAMPLE, 't.ts', 'Pair');
  assert.notEqual(alias, null);
  if (alias !== null) assert.equal(toArktsContextShape(alias, 't.ts').kind, 'typedef');

  const constant = byName(DSL_SAMPLE, 'view.ts', 'config');
  assert.notEqual(constant, null);
  if (constant !== null) {
    assert.equal(toArktsContextShape(constant, 'view.ts').kind, 'constant');
  }
});

test('toArktsContextShape：文本兜底的符号 index 记 degraded，AST 符号记 ok', () => {
  const textSymbol = byName(STRUCT_SAMPLE, 'Hello.ets', 'build');
  assert.notEqual(textSymbol, null);
  if (textSymbol !== null) {
    assert.equal(toArktsContextShape(textSymbol, 'x.ets').degraded.index, 'degraded');
  }

  const astSymbol = byName(CLASS_SAMPLE, 'Foo.ts', 'run');
  assert.notEqual(astSymbol, null);
  if (astSymbol !== null) {
    assert.equal(toArktsContextShape(astSymbol, 'x.ts').degraded.index, 'ok');
  }
});

test('toArktsContextShape：外部传入的 notes 被保留且「尽量而为」不重复', () => {
  const raw = byName(CLASS_SAMPLE, 'Foo.ts', 'run');
  assert.notEqual(raw, null);
  if (raw === null) throw new Error('unreachable');
  const extra = ['ArkTS 支持为尽力而为，无符号服务（04 §5.1）', '自定义说明'];
  const shape = toArktsContextShape(raw, 'x.ts', extra);
  const bestEffort = shape.degraded.notes.filter((n) => n.includes('尽力而为'));
  assert.equal(bestEffort.length, 1);
  assert.equal(shape.degraded.notes.includes('自定义说明'), true);
});

// ===========================================================================
// 补充：参数化装饰器（@Extend / @Styles 写在自由函数上）
// ===========================================================================

const EXTEND_SAMPLE = `@Extend(Text)
function fancy(color: string) {
  .fontColor(color)
}
`;

test('@Extend(Text)：带参数的装饰器被抽出，函数本身仍是 function', () => {
  // 实测：`@Extend(Text)` 被 grammar 收进一个独立 `ERROR` 节点，`function_declaration`
  // 是它的**后一个**兄弟。这一条验证「ERROR 兄弟里的装饰器也要收」。
  const raw = byName(EXTEND_SAMPLE, 'e.ets', 'fancy');
  assert.notEqual(raw, null);
  assert.equal(raw?.name, 'fancy');
  assert.equal(raw?.kindTag, 'function');
  assert.deepEqual(raw?.decorators, ['Extend']);
  assert.equal(raw?.signature, 'function fancy(color: string)');
  // 装饰器行（第 1 行）也能定位到这个函数。
  const atDecorator = at(EXTEND_SAMPLE, 'e.ets', 1);
  assert.equal(atDecorator?.name, 'fancy');
});

// ===========================================================================
// 补充：struct 成员头带访问修饰符
// ===========================================================================

const MODIFIER_SAMPLE = `@Component
struct M {
  @State private v: string = '{ not a block }'
  @Link(watch: 'onChange')
  value: number
  // struct Fake { }
  text: string = "}"
  build() {
    Text(this.v)
  }
}
`;

test('struct 成员：访问修饰符不吞掉名字（`@State private v: string` 的名字是 v）', () => {
  const raw = at(MODIFIER_SAMPLE, 'm.ets', 3);
  assert.equal(raw?.name, 'v');
  assert.equal(raw?.kindTag, 'property');
  assert.deepEqual(raw?.decorators, ['State']);
});

test('struct 文本兜底：字符串里的 `{` / `}` 与注释里的 `struct` 都不影响配对', () => {
  // `'{ not a block }'` 在字符串里、`// struct Fake { }` 在注释里；两者若被当成结构，
  // 后面的成员就会错位。这里断言它们的行号与 enclosing 都对。
  const struct = byName(MODIFIER_SAMPLE, 'm.ets', 'M');
  // 11 行从行首算：`@Component` 1、`struct M {` 2 … 末尾 `}` 11（模板串的结尾换行不算一行）。
  assert.equal(struct?.endLine, 11);
  assert.equal(byName(MODIFIER_SAMPLE, 'm.ets', 'Fake'), null);
  const text = at(MODIFIER_SAMPLE, 'm.ets', 7);
  assert.equal(text?.name, 'text');
  assert.equal(text?.enclosing, 'M');
});

test('struct 成员：@Link 的字符串参数里含 `w` 也不会被当成员名', () => {
  const raw = at(MODIFIER_SAMPLE, 'm.ets', 5);
  assert.equal(raw?.name, 'value');
  assert.deepEqual(raw?.decorators, ['Link']);
});

// ===========================================================================
// 补充：负数 / 越界行号
// ===========================================================================

test('行号越界与非法输入统一返回 null（不抛）', () => {
  const root = parse(CLASS_SAMPLE, 'Foo.ts').rootNode;
  assert.equal(findArktsSymbolAt(root, CLASS_SAMPLE, 0), null);
  assert.equal(findArktsSymbolAt(root, CLASS_SAMPLE, -1), null);
  assert.equal(findArktsSymbolAt(root, CLASS_SAMPLE, Number.NaN), null);
  // 行号远超文件末尾：AST 与文本层都取不到。
  assert.equal(findArktsSymbolAt(root, CLASS_SAMPLE, 9999), null);
});

// ===========================================================================
// 补充：多个 struct 的成员不串味（区间裁剪）
// ===========================================================================

const TWO_STRUCTS = `@Component
struct A {
  title: string = 'a'
  build() { Text('a') }
}
@Component
struct B {
  title: string = 'b'
  build() { Text('b') }
}
`;

test('两个 struct：同名成员各归各的 enclosing，不串味', () => {
  // 这条锁住 `scanMembers` 的区间起点：从 `{` 所在行开始扫，不是从文件第 1 行。
  // 不裁区间时 B 的成员表里会出现 A 的 title / build（两者都是深度 1）。
  const aTitle = at(TWO_STRUCTS, 'two.ets', 3);
  assert.equal(aTitle?.name, 'title');
  assert.equal(aTitle?.enclosing, 'A');

  const bTitle = at(TWO_STRUCTS, 'two.ets', 8);
  assert.equal(bTitle?.name, 'title');
  assert.equal(bTitle?.enclosing, 'B');

  const firstBuild = byName(TWO_STRUCTS, 'two.ets', 'build');
  assert.equal(firstBuild?.enclosing, 'A');
  assert.equal(firstBuild?.startLine, 4);
});

test('分行装饰器指向其成员，声明行和签名不含装饰器或间隔注释', () => {
  for (const container of ['struct', 'class']) {
    const source = [
      container + ' Card {', '  @State', '  // property', '  count: number = 0;',
      '  @Builder', '', '  /* method */', '  render(): void {}', '}',
    ].join('\n');
    const tree = parse(source, 'Card.ets');
    const roots = container === 'struct' ? [tree.rootNode, null] : [tree.rootNode];
    try {
      for (const root of roots) {
        for (const [line, start, name, decorator] of [[2, 4, 'count', 'State'], [5, 8, 'render', 'Builder']] as const) {
          const symbol = findArktsSymbolAt(root, source, line);
          assert.equal(symbol?.name, name);
          assert.equal(symbol?.startLine, start);
          assert.equal(symbol?.enclosing, 'Card');
          assert.deepEqual(symbol?.decorators, [decorator]);
          assert.ok(symbol?.signature.startsWith(name));
        }
      }
    } finally {
      tree.delete();
    }
  }
});

test('ERROR 中的合法参数装饰器可跨注释定位到函数，普通语法错误不能', () => {
  const source = ['@Extend(Text)', '// extension', '', 'function fancy() {}'].join('\n');
  const raw = at(source, 'Card.ets', 1);
  assert.equal(raw?.name, 'fancy');
  assert.equal(raw?.startLine, 4);
  assert.deepEqual(raw?.decorators, ['Extend']);
  assert.equal(at('???\nfunction fancy() {}', 'Card.ets', 1), null);
});

test('struct 参数装饰器允许嵌套调用和带括号的字符串', () => {
  const source = ['@Options(make(")"))', 'struct Box {', '  @Watch(make(")")) value: number = 1', '}'].join('\n');
  const box = findArktsSymbolAt(null, source, 1);
  const field = findArktsSymbolAt(null, source, 3);
  assert.equal(box?.startLine, 2);
  assert.deepEqual(box?.decorators, ['Options']);
  assert.equal(field?.name, 'value');
  assert.deepEqual(field?.decorators, ['Watch']);
});
