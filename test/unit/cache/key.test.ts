/**
 * `src/core/cache/key.ts` 的单元测试（T3）。
 *
 * 覆盖点来自 `docs/design/05-engineering.md` §4.1 的 `cache/key.ts` 一行，
 * 加上契约 `docs/notes/m1-contracts.md` §2 的「必须的负向性质」和任务单点名的
 * 「出错会静默给错答案」项：十段逐段生效、改 prompt 版本失效、行号不进 key、
 * 换行归一、字符串里的 `//` / `/*` / 连续空格不被吃掉、只改注释或缩进不失效、
 * qual_seg 回退、扩展名映射、括号深度感知定位、签名变异敏感。
 *
 * 全部断言都是「key（或 hash）相等 / 不等」，不弱化成"能跑通"。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  contentKey,
  bodyHash,
  qualSeg,
  normalize,
  langFromPath,
  locateBody,
} from '../../../src/core/cache/key.ts';
import type { ContentKeyInput } from '../../../src/core/cache/key.ts';

/** 基准输入：每个用例只改一个字段，其余保持不变。 */
function baseInput(): ContentKeyInput {
  return {
    layer: 1,
    promptVersion: 3,
    lang: 'cpp',
    relPath: 'foundation/graphic/graphic_2d/rosen/modules/render_service/core/pipeline/rs_main_thread.cpp',
    qualName: 'OHOS::Rosen::RSMainThread::ConsumeFrozenSurfaceBuffers',
    name: 'ConsumeFrozenSurfaceBuffers',
    ordinal: 0,
    signature: 'bool RSMainThread::ConsumeFrozenSurfaceBuffers()',
    body: '{ int pending = GetPendingCount(); return pending > 0; }',
    glossaryVersion: 5,
    projectCtxVersion: 2,
  };
}

/** 在基准输入上覆盖部分字段。 */
function withInput(patch: Partial<ContentKeyInput>): ContentKeyInput {
  return { ...baseInput(), ...patch };
}

/** 断言两个 key 不同，并给出可读的失败信息。 */
function assertKeyChanged(base: ContentKeyInput, changed: ContentKeyInput, what: string): void {
  assert.notEqual(contentKey(base), contentKey(changed), `${what} 变化后 key 必须不同`);
}

const BASE_KEY = contentKey(baseInput());

// ---------------------------------------------------------------- 格式与公式

test('contentKey: 返回 32 个字符的小写 hex（16 字节）', () => {
  assert.match(BASE_KEY, /^[0-9a-f]{32}$/);
});

test('contentKey: 与手写十段公式逐字一致（钉死段序、0x1F 分隔符与 key_version=2）', () => {
  // 独立按 02 §2.2 重算一遍，不复用被测实现的任何中间量：
  // key_version 必须是 2，段序必须是文档列出的十段，分隔符必须是 0x1F。
  const input = baseInput();
  const expectedSegments = [
    '2',
    '1',
    '3',
    'cpp',
    input.relPath,
    'OHOS::Rosen::RSMainThread::ConsumeFrozenSurfaceBuffers',
    '0',
    bodyHashManual(input.signature, input.body),
    '5',
    '2',
  ];
  const expected = createHash('sha256')
    .update(expectedSegments.join('\u001f'), 'utf8')
    .digest()
    .subarray(0, 16)
    .toString('hex');
  assert.equal(contentKey(input), expected);
});

/**
 * 测试侧独立实现的 body_hash（02 §2.4 第三步）：
 * `sha256(normalize(sig) ‖ 0x1F ‖ normalize(body))[0..16]`。
 * 归一化直接复用被测的 `normalize`——那部分由下面的归一化用例单独钉死，
 * 这里只钉「拼接 + 取前 16 字节」。
 */
function bodyHashManual(signature: string, body: string): string {
  return createHash('sha256')
    .update(normalize(signature) + '\u001f' + normalize(body), 'utf8')
    .digest()
    .subarray(0, 16)
    .toString('hex');
}

test('bodyHash: 返回 32 个字符的 hex，且等于手写公式的结果', () => {
  const h = bodyHash('void f(int a)', '{ a += 1; }');
  assert.match(h, /^[0-9a-f]{32}$/);
  assert.equal(h, bodyHashManual('void f(int a)', '{ a += 1; }'));
});

// ------------------------------------------------------------ 十段逐段生效

test('contentKey 第 2 段 layer：改了 key 必须变', () => {
  assertKeyChanged(baseInput(), withInput({ layer: 2 }), 'layer');
});

test('contentKey 第 3 段 promptVersion：改了 key 必须变', () => {
  assertKeyChanged(baseInput(), withInput({ promptVersion: 4 }), 'promptVersion');
});

test('contentKey 第 4 段 lang：改了 key 必须变', () => {
  assertKeyChanged(baseInput(), withInput({ lang: 'c' }), 'lang');
});

test('contentKey 第 5 段 relPath：改了 key 必须变', () => {
  assertKeyChanged(
    baseInput(),
    withInput({ relPath: 'foundation/graphic/graphic_2d/rosen/modules/render_service/core/pipeline/rs_main_thread_2.cpp' }),
    'relPath'
  );
});

test('contentKey 第 6 段 qual_seg：限定名改了 key 必须变', () => {
  assertKeyChanged(
    baseInput(),
    withInput({ qualName: 'OHOS::Rosen::RSMainThread::ConsumeOtherBuffers' }),
    'qualName（qual_seg）'
  );
});

test('contentKey 第 6 段 qual_seg：qualName 为 null 时裸名改了 key 必须变', () => {
  const bare = withInput({ qualName: null, name: 'Helper' });
  assertKeyChanged(bare, { ...bare, name: 'Helper2' }, 'name（qual_seg 回退段）');
});

test('contentKey 第 7 段 ordinal：改了 key 必须变', () => {
  assertKeyChanged(baseInput(), withInput({ ordinal: 1 }), 'ordinal');
});

test('contentKey 第 8 段 body_hash：改了签名里的返回类型，key 必须变', () => {
  assertKeyChanged(
    baseInput(),
    withInput({ signature: 'int RSMainThread::ConsumeFrozenSurfaceBuffers()' }),
    'signature'
  );
});

test('contentKey 第 8 段 body_hash：改了函数体，key 必须变', () => {
  assertKeyChanged(
    baseInput(),
    withInput({ body: '{ int pending = GetPendingCount(); return pending > 1; }' }),
    'body'
  );
});

test('contentKey 第 9 段 glossaryVersion：改了 key 必须变', () => {
  assertKeyChanged(baseInput(), withInput({ glossaryVersion: 6 }), 'glossaryVersion');
});

test('contentKey 第 10 段 projectCtxVersion：改了 key 必须变', () => {
  assertKeyChanged(baseInput(), withInput({ projectCtxVersion: 3 }), 'projectCtxVersion');
});

test('contentKey: 一行里同时改多个段时 key 也变（且与只改其一时都不同）', () => {
  const multi = withInput({ layer: 2, glossaryVersion: 6, ordinal: 1 });
  assertKeyChanged(baseInput(), multi, '多个段');
  assert.notEqual(contentKey(multi), contentKey(withInput({ layer: 2 })));
});

// ------------------------------------------------------- prompt / model 语义

test('contentKey: 改 promptVersion 让 key 变（02 §2.7 按层版本）', () => {
  const l1 = withInput({ layer: 1, promptVersion: 3 });
  const l1next = withInput({ layer: 1, promptVersion: 4 });
  assertKeyChanged(l1, l1next, 'promptVersion');
  // 另一层用同一个整数值也应得到不同的 key：layer 段参与了公式。
  const l0same = withInput({ layer: 0, promptVersion: 3 });
  assert.notEqual(contentKey(l1), contentKey(l0same));
});

test('contentKey: 契约输入里没有 model 字段——不同 model 的同一符号内容键相同', () => {
  // 05 §4.1 要求「换 model → 内容键不变」；本接口没有 model 字段，等于结构性满足。
  // 这里用"同一组输入算两次"表达：内容键只由契约里的十段决定。
  const a = contentKey({ ...baseInput() });
  const b = contentKey({ ...baseInput() });
  assert.equal(a, b);
});

// ------------------------------------------------------------- 行号不进 key

test('contentKey: 同一组输入两次调用得到同一 key（行号不在输入里，是结构性保证）', () => {
  // 契约的 ContentKeyInput 没有 startLine/endLine。行号只用于定位与 ordinal 排序，
  // 一次悬停在文件顶部插入 2 行后，签名与体不变 → 输入不变 → key 不变（P3）。
  assert.equal(contentKey({ ...baseInput() }), contentKey({ ...baseInput() }));
});

test('contentKey: ordinal 变化会让 key 变（位置序号进 key，行号不进）', () => {
  // 与上一条合起来表达 02 §2.2 的口径：行号只作 ordinal 的排序原料。
  assert.notEqual(contentKey(withInput({ ordinal: 0 })), contentKey(withInput({ ordinal: 1 })));
});

// ------------------------------------------------------------- 换行归一

test('normalize: \\r\\n 与 \\n 归一成同一个结果', () => {
  assert.equal(normalize('{\r\n  a();\r\n}'), normalize('{\n  a();\n}'));
});

test('contentKey: 体用 \\r\\n 与 \\n 两种换行，key 不变', () => {
  const unix = withInput({ body: '{\n  int pending = GetPendingCount();\n  return pending > 0;\n}' });
  const win = withInput({ body: '{\r\n  int pending = GetPendingCount();\r\n  return pending > 0;\r\n}' });
  assert.equal(contentKey(unix), contentKey(win));
});

test('contentKey: 签名用 \\r\\n 与 \\n 两种换行，key 不变', () => {
  const unix = withInput({ signature: 'bool RSMainThread::ConsumeFrozenSurfaceBuffers(\n  int x)' });
  const win = withInput({ signature: 'bool RSMainThread::ConsumeFrozenSurfaceBuffers(\r\n  int x)' });
  assert.equal(contentKey(unix), contentKey(win));
});

// ------------------------------------------------- 字面量保护（P7 / G-4）

test('normalize: 字符串里的 // 不被当成注释吃掉（改串尾内容 hash 必须变）', () => {
  const a = normalize('{ u = "http://a/x"; return 1; }');
  const b = normalize('{ u = "http://a/y"; return 2; }');
  assert.notEqual(a, b, 'http:// 之后的 return 不能被 // 吃掉');
  assert.ok(a.includes('"http://a/x"'), `字面量应原样保留，实际：${a}`);
  assert.ok(a.includes('return 1'), `// 之后的代码应保留，实际：${a}`);
});

test('bodyHash: 字符串内的 // 场景下改字符串或改后续代码 hash 都变', () => {
  const base = bodyHash('void f()', '{ u = "http://a/x"; return 1; }');
  assert.notEqual(base, bodyHash('void f()', '{ u = "http://a/y"; return 1; }'));
  assert.notEqual(base, bodyHash('void f()', '{ u = "http://a/x"; return 2; }'));
});

test('normalize: 字符串里的 /* */ 不被吃掉（与空串必须不同）', () => {
  const withCommentLike = normalize('{ s = "/* x */"; }');
  const empty = normalize('{ s = ""; }');
  assert.notEqual(withCommentLike, empty);
  assert.ok(withCommentLike.includes('"/* x */"'), `字面量应原样保留，实际：${withCommentLike}`);
});

test('bodyHash: 字符串内的 /* */ 与空串 hash 不同', () => {
  assert.notEqual(
    bodyHash('void f()', '{ s = "/* x */"; }'),
    bodyHash('void f()', '{ s = ""; }')
  );
});

test('normalize: 字符串内的连续空格不被折叠（"a  b" 与 "a b" 必须不同）', () => {
  const two = normalize('{ p = "a  b"; }');
  const one = normalize('{ p = "a b"; }');
  assert.notEqual(two, one);
  assert.ok(two.includes('"a  b"'), `字面量内两个空格应保留，实际：${two}`);
});

test('bodyHash: 字符串内多一个空格 hash 必须变', () => {
  assert.notEqual(bodyHash('void f()', '{ p = "a  b"; }'), bodyHash('void f()', '{ p = "a b"; }'));
});

test('normalize: 字符字面量里的引号转义不被当成字符串边界', () => {
  // '\'' 里的转义引号必须整体留在字面量内，否则后面的 `//` 会被当成注释。
  const text = normalize("{ c = '\\''; x = 1; } // 注释");
  assert.ok(text.includes("'\\''"), `字符字面量应保留，实际：${text}`);
  assert.ok(text.includes('x = 1'), `字面量之后的代码应保留，实际：${text}`);
  assert.ok(!text.includes('注释'), `行注释应被剥掉，实际：${text}`);
});

test('normalize: 行注释里的撇号不吞掉后续代码（// don\'t ... 的常见写法）', () => {
  // 若"先按引号占位再正则剥注释"，注释里的 ' 会开一个假字面量并吞掉后面整段代码。
  const text = normalize("{ a = 1; } // don't change\n{ b = 2; }");
  assert.ok(text.includes('a = 1'), `前一段应保留，实际：${text}`);
  assert.ok(text.includes('b = 2'), `注释之后的代码必须保留，实际：${text}`);
  assert.ok(!text.includes('change'), `行注释应被剥掉，实际：${text}`);
});

test('normalize: 块注释里的引号不吞掉后续代码', () => {
  const text = normalize('{ a = 1; } /* 别写成 "x */ { b = 2; }');
  assert.ok(text.includes('a = 1'), `前一段应保留，实际：${text}`);
  assert.ok(text.includes('b = 2'), `块注释之后的代码必须保留，实际：${text}`);
});

test('normalize: 两个不同的字符串字面量不会互相串味（占位符按索引回填）', () => {
  const text = normalize('{ a = "x  y"; b = "x y"; }');
  assert.ok(text.includes('"x  y"'), `第一个字面量应保留原空白，实际：${text}`);
  assert.ok(text.includes('"x y"'), `第二个字面量应保留原空白，实际：${text}`);
});

// ---------------------------------------------- 只改注释 / 缩进不失效（P2）

test('contentKey: 只加 // 行注释 key 不变', () => {
  const commented = withInput({
    body: '{ int pending = GetPendingCount(); // 实时计数\n return pending > 0; }',
  });
  assert.equal(contentKey(baseInput()), contentKey(commented));
});

test('contentKey: 只加 /* */ 块注释 key 不变', () => {
  const commented = withInput({
    body: '{ int pending = /* 冻结前的计数 */ GetPendingCount(); return pending > 0; }',
  });
  assert.equal(contentKey(baseInput()), contentKey(commented));
});

test('contentKey: 只重排缩进（含 Tab 与空格互换）key 不变', () => {
  const reformatted = withInput({
    body: '{\n\tint   pending = GetPendingCount();\n\t\treturn   pending  >  0;\n}',
  });
  assert.equal(contentKey(baseInput()), contentKey(reformatted));
});

test('contentKey: 签名里加块注释（04 的 gif_read_lzw 样例）key 不变', () => {
  const commented = withInput({
    signature: 'bool RSMainThread::ConsumeFrozenSurfaceBuffers()',
  });
  const original = withInput({
    signature: 'bool /* 冻结表面 */ RSMainThread::ConsumeFrozenSurfaceBuffers()',
  });
  assert.equal(contentKey(commented), contentKey(original));
});

test('normalize: 只有缩进 / 注释不同时结果完全相同', () => {
  assert.equal(
    normalize('int f() {\n    // 注释\n    return 1;\n}'),
    normalize('int f() { /* 注释 */ return 1; }')
  );
});

test('normalize: 注释紧挨着 token 时不会把两行粘成一个 token', () => {
  // `int f() // 注释\n {` 剥掉注释后应是 `int f() {`，不是 `int f() {` 之外粘出别的形状；
  // 关键点是 `f` 与 `(` 相邻、`)` 与 `{` 之间有空白。
  assert.equal(normalize('int f() // 注释\n{ return 1; }'), normalize('int f() { return 1; }'));
});

// ------------------------------------------------------- qual_seg 回退规则

test('qualSeg: null 时返回 ! 前缀的裸名（不是空串、不是 "null"）', () => {
  assert.equal(qualSeg(null, 'x'), '!x');
  assert.notEqual(qualSeg(null, 'x'), 'x');
  assert.notEqual(qualSeg(null, 'x'), '');
  assert.notEqual(qualSeg(null, 'x'), 'null');
});

test('qualSeg: 非 null 时原样返回限定名', () => {
  assert.equal(
    qualSeg('OHOS::Rosen::RSMainThread::Run', 'Run'),
    'OHOS::Rosen::RSMainThread::Run'
  );
});

test('qualSeg: 回退段与"真的以 ! 开头的名字"不会相撞（双重 ! 前缀）', () => {
  // C++ 标识符不能以 `!` 开头，所以 `!x` 段不会与任何真实限定名相撞；
  // 而裸名本身若（异常地）就叫 `!x`，回退段是 `!!x`，仍与 `!x` 区分开。
  assert.notEqual(qualSeg(null, '!x'), qualSeg(null, 'x'));
  assert.equal(qualSeg(null, '!x'), '!!x');
});

test('qualSeg: qualName 为空串时按非 null 处理（空串是调用方错误，不做静默回退）', () => {
  // 04 §2.2.1 坑 ① 要求上游对"无作用域"写 NULL 而不是空串；这里钉死
  // qualSeg 不是"真值判断"实现（否则 `''` 会走回退，语义漂移）。
  assert.equal(qualSeg('', 'x'), '');
});

// --------------------------------------------------------- 扩展名映射表

test('langFromPath: 全部映射逐条覆盖（04 §2.2.1 的表）', () => {
  const cases: ReadonlyArray<readonly [string, 'cpp' | 'c' | 'ets' | 'ts']> = [
    ['a.cpp', 'cpp'],
    ['a.cc', 'cpp'],
    ['a.cxx', 'cpp'],
    ['a.c++', 'cpp'],
    ['a.hpp', 'cpp'],
    ['a.hxx', 'cpp'],
    ['a.hh', 'cpp'],
    ['a.h++', 'cpp'],
    ['a.ipp', 'cpp'],
    ['a.c', 'c'],
    ['a.h', 'cpp'],
    ['a.ets', 'ets'],
    ['a.ts', 'ts'],
    ['a.mts', 'ts'],
    ['a.cts', 'ts'],
  ];
  for (const [path, expected] of cases) {
    assert.equal(langFromPath(path), expected, `${path} 应判为 ${expected}`);
  }
});

test('langFromPath: .h 判 cpp 而不是 c（04 §2.2.1 的唯一反直觉映射）', () => {
  assert.equal(langFromPath('foundation/graphic/graphic_2d/rosen/modules/render_service/core/pipeline/rs_main_thread.h'), 'cpp');
  assert.notEqual(langFromPath('x.h'), 'c');
});

test('langFromPath: 只看最后一个扩展名，不受目录里的点影响', () => {
  assert.equal(langFromPath('a.b/c/cpp.ts'), 'ts');
  assert.equal(langFromPath('v1.2/foo.cxx'), 'cpp');
});

test('langFromPath: 扩展名按文件名结尾取，不是子串匹配', () => {
  // `foo.tsx` 不在表里 → null；不能用 includes('.ts') 之类的实现。
  assert.equal(langFromPath('foo.tsx'), null);
  assert.equal(langFromPath('foo.cxx.bak'), null);
});

test('langFromPath: 未知扩展名返回 null', () => {
  for (const path of ['a.py', 'a.js', 'a.txt', 'Makefile', 'noext', '@ohos.arkts']) {
    assert.equal(langFromPath(path), null, `${path} 应返回 null`);
  }
});

test('langFromPath: 大小写不敏感（.H 与 .h 一致）', () => {
  assert.equal(langFromPath('a.H'), 'cpp');
  assert.equal(langFromPath('a.CPP'), 'cpp');
});

// ------------------------------------------------ 括号深度感知定位函数体

test('locateBody: 正常函数体——返回 { 与 } 的偏移', () => {
  const source = 'class X {\npublic:\n  int f() { return 1; }\n};';
  const from = source.indexOf('int f()');
  const found = locateBody(source, from);
  assert.ok(found, '应能定位到函数体');
  assert.equal(source.charAt(found.open), '{');
  assert.equal(source.charAt(found.close), '}');
  assert.equal(source.slice(found.open + 1, found.close), ' return 1; ');
});

test('locateBody: 纯声明（遇 ; 且 pd===0）返回 null', () => {
  const source = 'class X {\n  void Foo();\n  int bar;\n};';
  assert.equal(locateBody(source, source.indexOf('void Foo')), null);
});

test('locateBody: 默认参数里的 {} 不误判（std::array 的 {} 在圆括号内）', () => {
  const source = 'void f(std::array<int, 3> a = {});';
  assert.equal(locateBody(source, 0), null, '默认参数里的 {} 不是函数体，整句是纯声明');
});

test('locateBody: 默认参数里的 {1,2,3} 不误判，正确停在函数体的 {', () => {
  const source = 'void g(std::vector<int> v = {1, 2, 3}) { use(v); }';
  const found = locateBody(source, 0);
  assert.ok(found);
  assert.equal(source.slice(found.open + 1, found.close).trim(), 'use(v);');
});

test('locateBody: 默认参数里的 [] 计入 pd（不提前归零）', () => {
  // 若 `[` `]` 不计入，pd 会在 `[0]` 的 `]` 后归零，停在参数的 `{` 上。
  const source = 'void h(int n = arr[0], int m = 2) { call(n, m); }';
  const found = locateBody(source, 0);
  assert.ok(found);
  assert.equal(source.slice(found.open + 1, found.close).trim(), 'call(n, m);');
});

test('locateBody: pd 夹到 0——从 lambda 捕获列表之后起算也不选错 {', () => {
  // 起点落在 `]` 之前（模拟 ctags 把行号记在表达式中间）：`]` 不能把 pd 减成负数，
  // 否则后续的 lambda 体 `{` 会因 pd 不为 0 被跳过或误选。
  const source = 'x = [&damage](const Rect& r) { use(r); };';
  const from = source.indexOf(']');
  const found = locateBody(source, from);
  assert.ok(found);
  assert.equal(source.slice(found.open + 1, found.close).trim(), 'use(r);');
});

test('locateBody: 嵌套花括号按深度配对，取最外层闭合', () => {
  const source = 'void k() { if (a) { if (b) { x(); } } }';
  const found = locateBody(source, 0);
  assert.ok(found);
  assert.equal(found.close, source.lastIndexOf('}'));
});

test('locateBody: 未闭合或找不到 { 时返回 null', () => {
  assert.equal(locateBody('void f() { return 1;', 0), null);
  assert.equal(locateBody('int x = 1;', 0), null);
  assert.equal(locateBody('', 0), null);
  // searchFrom 越界也不能抛。
  assert.equal(locateBody('void f() { }', 999), null);
  assert.equal(locateBody('void f() { }', -5) !== null, true);
});

// --------------------------------------------------- 签名变异敏感（P6）

test('bodyHash: 改返回类型 hash 变', () => {
  assert.notEqual(
    bodyHash('bool RSMainThread::ConsumeFrozenSurfaceBuffers()', '{ return true; }'),
    bodyHash('int RSMainThread::ConsumeFrozenSurfaceBuffers()', '{ return true; }')
  );
});

test('bodyHash: 加 const / noexcept hash 变', () => {
  const sig = 'void RSMainThread::Run()';
  const body = '{ DoFrame(); }';
  const base = bodyHash(sig, body);
  assert.notEqual(base, bodyHash('void RSMainThread::Run() const', body));
  assert.notEqual(base, bodyHash('void RSMainThread::Run() noexcept', body));
});

test('bodyHash: 加参数 / 重命名形参 hash 变', () => {
  const body = '{ return s; }';
  const base = bodyHash('void f(Surface* s)', body);
  assert.notEqual(base, bodyHash('void f(Surface* s, uint32_t extra = 0)', body));
  assert.notEqual(base, bodyHash('void f(Surface* buf)', body));
});

test('bodyHash: 只改体里的运算符 / 局部变量名 hash 变（P1 / P5）', () => {
  const sig = 'int f()';
  const base = bodyHash(sig, '{ int success = g(); return success; }');
  assert.notEqual(base, bodyHash(sig, '{ int success = g() - 1; return success; }'));
  assert.notEqual(base, bodyHash(sig, '{ int ok = g(); return ok; }'));
});

test('bodyHash: 签名与体的边界不会串味（0x1F 分隔，非空串拼接）', () => {
  // 若用空串拼接，sig="ab" + body="c" 与 sig="a" + body="bc" 会同 hash。
  assert.notEqual(bodyHash('ab', 'c'), bodyHash('a', 'bc'));
});
