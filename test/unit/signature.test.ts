/**
 * `core/signature.ts`：从函数签名保守解析参数名与返回类型。
 *
 * 之所以把「解析不出」也逐条钉死：这些值会直接拼进用户看到的问题
 * （「它和 undefined 的锁是什么关系？」），所以「不确定就返回空」是契约的一部分，
 * 不是实现细节。下面每个 `assertSignature` 都同时检查 `paramNames` 与 `returnType`，
 * 避免只测了一半。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseSignature } from '../../src/core/signature.ts';

/** 断言一整条解析结果（逐字段，避免只测一半）。 */
function assertSignature(
  signature: string | null | undefined,
  expected: { paramNames: string[]; returnType: string | null },
  hint = '',
): void {
  const got = parseSignature(signature);
  assert.deepEqual(got, expected, `${hint} 签名 ${JSON.stringify(signature)}`);
}

/* ------------------------------------------------------------------ */
/* 1. 常规能解析的形状                                                  */
/* ------------------------------------------------------------------ */

test('常规 C++ 函数：返回类型 + 多个有名字的参数', () => {
  assertSignature('void Foo(int a, const std::string& b)', {
    paramNames: ['a', 'b'],
    returnType: 'void',
  });
});

test('模板返回类型：尖括号里的逗号不被当成参数分隔符', () => {
  assertSignature('Result<T> Bar()', { paramNames: [], returnType: 'Result<T>' });
  assertSignature('std::vector<std::pair<int, int>> Build(std::map<int, int> m)', {
    paramNames: ['m'],
    returnType: 'std::vector<std::pair<int, int>>',
  });
});

test('函数指针参数：`(*cb)(int)` 不会被逗号切错，名字取 cb', () => {
  assertSignature('void SetCallback(void (*cb)(int))', {
    paramNames: ['cb'],
    returnType: 'void',
  });
  // 函数指针参数里带两个参数：`int, int` 的逗号在括号里，不切。
  assertSignature('void Set(void (*cb)(int, int), int n)', {
    paramNames: ['cb', 'n'],
    returnType: 'void',
  });
  // 引用形式的回调参数。
  assertSignature('void On(void (&cb)(const std::string&))', {
    paramNames: ['cb'],
    returnType: 'void',
  });
});

test('数组参数：取方括号前的名字', () => {
  assertSignature('int main(int argc, char* argv[])', {
    paramNames: ['argc', 'argv'],
    returnType: 'int',
  });
});

test('默认实参被剥掉，不污染名字', () => {
  assertSignature('void Configure(int mode = 0, bool enabled = true)', {
    paramNames: ['mode', 'enabled'],
    returnType: 'void',
  });
  // `==` 不是默认值分隔符：整段 `bool a == b` 不是合法参数，按保守原则整条放弃参数。
  assertSignature('void Eq(bool a == b)', { paramNames: [], returnType: 'void' });
});

/* ------------------------------------------------------------------ */
/* 2. 修饰符：存储类、导出宏、const / override / = default              */
/* ------------------------------------------------------------------ */

test('存储类与导出宏前缀被剥掉，返回类型是真类型', () => {
  assertSignature('static int ReadBytes(int n)', { paramNames: ['n'], returnType: 'int' });
  assertSignature('RS_EXPORT void Init()', { paramNames: [], returnType: 'void' });
  assertSignature('static RSB_EXPORT Result<T> Make(T v)', {
    paramNames: ['v'],
    returnType: 'Result<T>',
  });
});

test('尾部 const / override / = default / = 0 / 分号被剥掉', () => {
  assertSignature('void Run() const', { paramNames: [], returnType: 'void' });
  assertSignature('int Size() const noexcept', { paramNames: [], returnType: 'int' });
  assertSignature('void Hook() override;', { paramNames: [], returnType: 'void' });
  assertSignature('virtual void On() = 0;', { paramNames: [], returnType: 'void' });
  assertSignature('Foo(Foo&&) = default;', { paramNames: [], returnType: null });
});

test('C++ 尾置返回类型被折成前置形式', () => {
  assertSignature('auto Count(int n) -> size_t', { paramNames: ['n'], returnType: 'size_t' });
});

/* ------------------------------------------------------------------ */
/* 3. ArkTS / TypeScript 形状                                          */
/* ------------------------------------------------------------------ */

test('ArkTS 类型注解参数与冒号后的返回类型', () => {
  assertSignature('greet(msg: string): void', { paramNames: ['msg'], returnType: 'void' });
  assertSignature('async run(a: string, b?: number): Promise<void>', {
    paramNames: ['a', 'b'],
    returnType: 'Promise<void>',
  });
});

test('TS 的 function 前缀不算返回类型', () => {
  assertSignature('function resetAll(counter: Counter): void', {
    paramNames: ['counter'],
    returnType: 'void',
  });
  // `export default class Foo` 这种类签名没有参数表，整体不解析。
  assertSignature('export default class Foo extends Bar', { paramNames: [], returnType: null });
});

/* ------------------------------------------------------------------ */
/* 4. 保守：解析不了就返回空，绝不猜                                     */
/* ------------------------------------------------------------------ */

test('多个顶层括号组（函数指针变量 / 返回函数指针的函数）→ 整体不解析', () => {
  // `void (*getHandler())(int)`：两个顶层括号组，参数表到底哪一组不确定。
  assertSignature('void (*getHandler())(int)', { paramNames: [], returnType: null });
  // 函数指针变量本身。
  assertSignature('bool (*ComponentHybridSwitch)()', { paramNames: [], returnType: null });
});

test('截断或括号不平衡 → 整体不解析', () => {
  assertSignature('void Foo(int a, const char* p', { paramNames: [], returnType: null });
  assertSignature('void Foo(int a))', { paramNames: [], returnType: null });
  assertSignature('Result<T Bar()', { paramNames: [], returnType: null });
});

test('无名参数不编造名字', () => {
  assertSignature('int Add(int, int)', { paramNames: [], returnType: 'int' });
  assertSignature('void F(Foo)', { paramNames: [], returnType: 'void' });
  assertSignature('void F(const std::string&)', { paramNames: [], returnType: 'void' });
  // `void` 参数表等于「无参」。
  assertSignature('int Get(void)', { paramNames: [], returnType: 'int' });
});

test('运算符 / 构造 / 析构：返回类型为 null，参数仍可解析', () => {
  assertSignature('bool operator==(const W& other) const', {
    paramNames: ['other'],
    returnType: null,
  });
  assertSignature('W::W(int n)', { paramNames: ['n'], returnType: null });
  assertSignature('W::~W()', { paramNames: [], returnType: null });
});

test('带参数的宏前缀、带说明符的宏、requires 子句 → 整体不解析', () => {
  // `RS_DECL(x) void Foo()`：宏边界无法从文本判断。
  assertSignature('RENDER_API(1) void Foo(int a)', { paramNames: [], returnType: null });
  // `requires` 子句边界不确定。
  assertSignature('void Foo(int a) requires C<T>', { paramNames: [], returnType: null });
});

test('一类宏调用参数里的括号被当成参数表：宁可少给也不误切（已知取舍）', () => {
  // `SOME_EXPORT(x) int Foo(int a)` 的顶层括号组是宏的 `(x)`，返回类型 `int Foo(int a)`
  // 里还带括号——但顶层只有一个括号组，会走到「返回类型带括号 → null」的保守分支。
  assertSignature('SOME_EXPORT(x) int Foo(int a)', { paramNames: [], returnType: null });
});

test('非函数签名（类 / 变量 / 空）→ 空结果', () => {
  assertSignature('export type Pair<T> = [T, T]', { paramNames: [], returnType: null });
  assertSignature('const config =', { paramNames: [], returnType: null });
  assertSignature('', { paramNames: [], returnType: null });
  assertSignature('   ', { paramNames: [], returnType: null });
  assertSignature(null, { paramNames: [], returnType: null });
  assertSignature(undefined, { paramNames: [], returnType: null });
});
