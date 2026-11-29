/**
 * `classBody` 的成员名扫描：内联方法体、`::` 限定类型、构造/析构噪声。
 *
 * 这三条都是拿真实 OpenHarmony 头文件实测出来的，不是假想边界：
 * - `rs_node.h` 的 `class RSNode`（90–2265 行，类体 2175 行）修前只列出 **5** 个成员
 *   ——第 103 行那个 `}` 是 `GetType()` 内联方法体的结束花括号，被当成类结束。
 *   `SetId` / `GetId` / `AttachTransition` 等 99% 的公开接口全丢。
 * - `rs_node.h` 里 3 处 `static RSB_EXPORT std::shared_ptr<RSIRenderClient> ...` 的成员名
 *   被抽成 `std`（`split(':')` 把 `::` 切开了）。
 * - 名额只有 20 个，构造函数 / 析构 / `operator=` 排在最前，把真成员挤出去。
 *
 * 夹具因此照真实形态写：导出宏夹在 `class` 与类名之间、Doxygen 注释块、
 * `public:` / `private:` 分段、内联方法体、`std::` 限定的返回类型。
 * 玩具夹具（单行 `class A { int x; };`）正是这个缺陷活到今天的原因。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { nonFunctionBody } from '../../../src/core/parse/extract.ts';
import { findSymbolByName } from '../../../src/core/parse/cpp.ts';
import type { RawSymbol } from '../../../src/core/parse/cpp.ts';
import { initSyntax } from '../../../src/core/parse/treesitter.ts';
import type { SyntaxHandle } from '../../../src/core/parse/treesitter.ts';

const REPO_ROOT = process.cwd();
let syntax: SyntaxHandle;

test.before(async () => {
  syntax = await initSyntax(REPO_ROOT);
});

test.after(() => {
  syntax.dispose();
});

/** 按类名取 `RawSymbol`（导出宏由 `treesitter.ts` 在解析前等长屏蔽）。 */
function classRaw(source: string, name: string): RawSymbol | null {
  const tree = syntax.parse(source, 'sample.h');
  assert.notEqual(tree, null);
  if (tree === null) return null;
  return findSymbolByName(tree.rootNode, source, name);
}

/** 取 `classBody` 输出的成员名列表；没有成员行时返回 `[]`。 */
function memberNames(body: string): string[] {
  const line = body.split('\n').find((l) => l.startsWith('// 本类成员'));
  if (line === undefined) return [];
  return line
    .replace(/^\/\/ 本类成员(?:（[^）]*）)?：\s*/, '')
    .split(', ')
    .filter((s) => s !== '');
}

/** 取 `（共 N 个，以下 M 个）` 里的 N；没有该提示时返回 `null`。 */
function totalMembers(body: string): number | null {
  const line = body.split('\n').find((l) => l.startsWith('// 本类成员')) ?? '';
  const m = /共 (\d+) 个/.exec(line);
  return m === null ? null : Number(m[1]);
}

function bodyOf(source: string, name: string): string {
  const raw = classRaw(source, name);
  assert.notEqual(raw, null, `${name} 应能按名找到`);
  return nonFunctionBody(raw!, source, 'class') ?? '';
}

// ---------------------------------------------------------------------------
// 1. 缺陷一：内联方法体的 `}` 不是类结束
// ---------------------------------------------------------------------------

/** 真实 `rs_node.h` 的形态：导出宏、Doxygen、分段、内联方法、`std::` 返回类型。 */
const RS_NODE_SHAPE = `/*
 * Copyright (c) 2021 Huawei Device Co., Ltd.
 * Licensed under the Apache License, Version 2.0.
 */

#ifndef ROSEN_CORE_UI_RS_NODE_SAMPLE_H
#define ROSEN_CORE_UI_RS_NODE_SAMPLE_H

#include <cstdint>
#include <memory>

namespace OHOS {
namespace Rosen {
class RSC_EXPORT RSNode : public RSBaseNode {
public:
    /**
     * @brief 节点类型。
     */
    virtual RSUINodeType GetType() const
    {
        return RSUINodeType::RS_NODE;
    }

    /**
     * @brief 设置节点 id。
     * @param id 目标 id。
     */
    RSB_EXPORT void SetId(uint64_t id);
    RSB_EXPORT uint64_t GetId() const;

    virtual void AttachTransition(
        const std::shared_ptr<RSNode>& transition);

private:
    static RSB_EXPORT std::shared_ptr<RSIRenderClient> CreateRenderServiceClient();
    uint64_t id_ = 0;
};
} // namespace Rosen
} // namespace OHOS
#endif
`;

test('classBody: 内联方法体的结束花括号不结束类扫描，其后的成员仍要列出', () => {
  // GoF：`GetType()` 的 `}` 缩进 4，深于类声明行（缩进 0），不能当类结束。
  const body = bodyOf(RS_NODE_SHAPE, 'RSNode');
  const names = memberNames(body);
  assert.ok(names.includes('GetType'), `内联方法本身是成员：${names.join(',')}`);
  for (const expected of ['SetId', 'GetId', 'AttachTransition', 'CreateRenderServiceClient', 'id_']) {
    assert.ok(names.includes(expected), `内联方法之后的 ${expected} 必须列出：${names.join(',')}`);
  }
  // 顺序也照着声明走：GetType 在最前，其后是 SetId（不是被截断后的空清单）。
  assert.equal(names[0], 'GetType', `首成员应是 GetType：${names.join(',')}`);
  assert.ok(names.indexOf('SetId') < names.indexOf('GetId'), '成员按声明顺序排列');
});

test('classBody: 内联方法体内部的行不当成员（`return x;` 的 x 不占名额）', () => {
  // 继续往下扫描之后，方法体里的局部名会被错误地当成成员，必须先按缩进排掉。
  const body = bodyOf(RS_NODE_SHAPE, 'RSNode');
  const names = memberNames(body);
  for (const noise of ['return', 'RS_NODE', 'RSUINodeType']) {
    assert.ok(!names.includes(noise), `方法体内部不是成员，不能出现 ${noise}：${names.join(',')}`);
  }
  // `（共 N 个，以下 M 个）` 后缀只用来告诉读者「还有更多」：总数没超上限时不该出现，
  // 出现反而会让读者以为被截断了。所以这里正确值是 null，而不是 names.length。
  assert.equal(totalMembers(body), null, '未超上限时不应出现「共 N 个」提示');
});

test('classBody: 类声明在 namespace 里带缩进时，`};` 仍被识别为类结束', () => {
  const source = `namespace OHOS {
    class Nested {
    public:
        void Before() { }
        void After();
    };
}
`;
  const body = bodyOf(source, 'Nested');
  assert.deepEqual(memberNames(body), ['Before', 'After'], `只列类体一级的成员：${JSON.stringify(body)}`);
});

test('classBody: 类声明行与 `{` 分处两行时，缩进判据仍按声明行算', () => {
  const source = `class Split : public Base
{
public:
    void A() { }
    void B();
};
`;
  assert.deepEqual(memberNames(bodyOf(source, 'Split')), ['A', 'B']);
});

// ---------------------------------------------------------------------------
// 2. 缺陷二：`std::` 不能把名字切成 `std`
// ---------------------------------------------------------------------------

test('memberNameFromLine: std::shared_ptr<X> foo 抽 foo，不是 std / shared_ptr', () => {
  const source = `class Factory {
public:
    static std::shared_ptr<Renderer> Create();
    static std::unique_ptr<Thing> Make(Args args);
    std::vector<std::pair<int, int>> items;
    unsigned flag : 3;
};
`;
  const names = memberNames(bodyOf(source, 'Factory'));
  assert.ok(names.includes('Create'), `std::shared_ptr 的成员名应是 Create：${JSON.stringify(names)}`);
  assert.ok(names.includes('Make'), `std::unique_ptr 的成员名应是 Make：${JSON.stringify(names)}`);
  assert.ok(names.includes('items'), `模板实参里的 :: 不能干扰：${JSON.stringify(names)}`);
  assert.ok(!names.includes('std'), `限定符 \`::\` 不是位域的冒号：${JSON.stringify(names)}`);
  assert.ok(!names.includes('shared_ptr') && !names.includes('unique_ptr'), '类型名不是成员名');
  assert.ok(names.includes('flag'), `位域仍要取冒号前的名字：${JSON.stringify(names)}`);
  assert.deepEqual(
    names.filter((n) => n === 'std'),
    [],
    '3 个静态工厂不能变成 3 个 std（真实 rs_node.h 的形态）',
  );
});

// ---------------------------------------------------------------------------
// 3. 缺陷三：构造 / 析构 / operator= 不占名额
// ---------------------------------------------------------------------------

test('classBody: 构造函数、析构函数、operator= 不出现在成员名列表', () => {
  const source = `class Capable {
public:
    Capable() = default;
    Capable(const Capable&) = delete;
    Capable& operator=(const Capable&) = delete;
    virtual ~Capable();
    void DoWork();
    int Count() const;
};
`;
  const body = bodyOf(source, 'Capable');
  assert.deepEqual(memberNames(body), ['DoWork', 'Count'], `噪声必须让出名额：${JSON.stringify(body)}`);
});

test('classBody: 噪声排在前 20 个时，名额让给真成员（总数也不含噪声）', () => {
  const fields = Array.from({ length: 22 }, (_unused, i) => `    int m${i};`).join('\n');
  const source = `class RSC_EXPORT Wide : public Base {
public:
    Wide() = default;
    Wide(const Wide&) = delete;
    Wide& operator=(const Wide&) = delete;
    virtual ~Wide();
    RSB_EXPORT void SetId(uint64_t id) { id_ = id; }
    RSB_EXPORT uint64_t GetId() const { return id_; }
${fields}
};
`;
  const body = bodyOf(source, 'Wide');
  const names = memberNames(body);
  assert.equal(names.length, 20, `仍截到 20 个：${JSON.stringify(names)}`);
  assert.equal(names[0], 'SetId', `首成员必须是真成员：${JSON.stringify(names)}`);
  assert.ok(!names.includes('Wide'), '构造/析构不占名额');
  assert.ok(!names.includes('operator'), 'operator= 不占名额');
  // 2 个方法 + 22 个字段 = 24 个真成员；4 个噪声不计入。
  assert.equal(totalMembers(body), 24, `总数应只数真成员：${JSON.stringify(body)}`);
});

// ---------------------------------------------------------------------------
// 4. 边界：空类 / 单行类 / endLine 越界
// ---------------------------------------------------------------------------

test('classBody: 空类、单行类不崩也不列成员', () => {
  const empty = bodyOf('class Empty\n{\n};\n', 'Empty');
  assert.ok(empty.includes('class Empty'), `声明行仍在：${JSON.stringify(empty)}`);
  assert.deepEqual(memberNames(empty), [], '空类没有成员行');

  const oneLine = bodyOf('class Tiny { int x; };\n', 'Tiny');
  assert.ok(!oneLine.includes('{'), `单行类同样不给花括号：${JSON.stringify(oneLine)}`);
  assert.deepEqual(memberNames(oneLine), [], '成员全在 `{` 那一行，扫不到就不列');
});

test('classBody: endLine 越界时按实际行数夹紧，不崩', () => {
  // 直接构造 `RawSymbol`：主路径上 `endLine` 来自 tree-sitter，但边界必须自己兜住。
  const source = 'class Bounded {\npublic:\n    void Run();\n};\n';
  const raw: RawSymbol = {
    name: 'Bounded',
    scope: null,
    kindTag: 'class',
    isDefinition: true,
    startLine: 1,
    endLine: 999,
    signature: 'class Bounded',
    body: null,
    inClassScope: false,
    bodyOpenOffset: 15,
  };
  const body = nonFunctionBody(raw, source, 'class') ?? '';
  assert.ok(body.includes('class Bounded'), `声明行仍在：${JSON.stringify(body)}`);
  assert.deepEqual(memberNames(body), ['Run'], `不能因 endLine 越界丢成员：${JSON.stringify(body)}`);
});
