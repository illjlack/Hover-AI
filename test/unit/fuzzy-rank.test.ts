/**
 * `src/core/fuzzy.ts` 的单元测试：打分单调性、排序去重、截断、`parsePicks` 白名单、
 * 文件内定义扫描。
 *
 * 守的都是「可解释、确定性」这一类不变量：同一输入永远同一输出，强匹配档永远高于
 * 弱匹配档，模型编造的 id 永远进不来。不测 vscode 层，也不启动编辑器。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_CANDIDATES, identifierTokens, isCandidatePath, parsePicks, rankCandidates,
  scanDefinitions, scoreCandidate, type FuzzyCandidate,
} from '../../src/core/fuzzy.ts';

/** 造一条候选；未给的字段用与名字一致的安全默认值。 */
function candidate(overrides: Partial<FuzzyCandidate> & Pick<FuzzyCandidate, 'name'>): FuzzyCandidate {
  const name = overrides.name;
  return {
    id: `${overrides.path ?? 'src/a.cpp'}:${overrides.line ?? 1}:${overrides.column ?? 1}`,
    name,
    kind: overrides.kind ?? 'function',
    path: overrides.path ?? 'src/a.cpp',
    line: overrides.line ?? 1,
    column: overrides.column ?? 1,
    signature: overrides.signature ?? `${name}()`,
    ...(overrides.sameFile !== undefined ? { sameFile: overrides.sameFile } : {}),
  };
}

const QUERY = 'ReadConfig';

/* ------------------------------------------------------------------ */
/* 1. 打分档位单调性                                                    */
/* ------------------------------------------------------------------ */

test('scoreCandidate: 完全相等 > 前缀 > 大小写不敏感相等 > 子串 > 模糊子序列', () => {
  const exact = scoreCandidate(candidate({ name: 'ReadConfig' }), QUERY);
  const prefix = scoreCandidate(candidate({ name: 'ReadConfigFile' }), QUERY);
  const ciEqual = scoreCandidate(candidate({ name: 'readconfig' }), QUERY);
  const substring = scoreCandidate(candidate({ name: 'TryReadConfigNow' }), QUERY);
  const fuzzy = scoreCandidate(candidate({ name: 'RenderDocumentCfg' }), QUERY);

  assert.ok(exact > prefix, `exact(${exact}) 应高于 prefix(${prefix})`);
  assert.ok(prefix > ciEqual, `prefix(${prefix}) 应高于大小写不敏感相等(${ciEqual})`);
  assert.ok(ciEqual > substring, `大小写不敏感相等(${ciEqual}) 应高于子串(${substring})`);
  assert.ok(substring > fuzzy, `子串(${substring}) 应高于模糊子序列(${fuzzy})`);
});

test('scoreCandidate: 完全相等为最高档，且分数落在 [0,1]', () => {
  const score = scoreCandidate(candidate({ name: 'ReadConfig' }), 'ReadConfig');
  assert.ok(score > 0.9 && score <= 1, `完全相等应接近 1，实际 ${score}`);
  for (const name of ['ReadConfig', 'readconfig', 'x', 'RenderDocumentCfg']) {
    const value = scoreCandidate(candidate({ name }), 'rc');
    assert.ok(value >= 0 && value <= 1, `${name} 的分数越界：${value}`);
  }
});

test('scoreCandidate: 名字完全不匹配时为 0（长句里也没有标识符线索）', () => {
  assert.equal(scoreCandidate(candidate({ name: 'AlphaBeta' }), 'zzz'), 0);
});

test('scoreCandidate: 驼峰/下划线首字母命中（rc → ReadConfig）', () => {
  const camel = scoreCandidate(candidate({ name: 'ReadConfig' }), 'rc');
  const snake = scoreCandidate(candidate({ name: 'read_config' }), 'rc');
  assert.ok(camel > 0, `驼峰缩写应命中，实际 ${camel}`);
  assert.ok(snake > 0, `下划线缩写应命中，实际 ${snake}`);
  // 缩写命中应低于同名的前缀命中。
  assert.ok(camel < scoreCandidate(candidate({ name: 'ReadConfig' }), 'Read'));
});

test('scoreCandidate: 同文件与路径命中只在本名已命中时加成', () => {
  const base = scoreCandidate(candidate({ name: 'ReadConfig', path: 'src/other.cpp' }), 'ReadConfig');
  const sameFile = scoreCandidate(
    candidate({ name: 'ReadConfig', path: 'src/other.cpp', sameFile: true }),
    'ReadConfig',
  );
  assert.ok(sameFile > base, '同文件应有一点点加成');

  // 名字完全不匹配时，即使路径带 query 也不应凭空得分。
  assert.equal(scoreCandidate(candidate({ name: 'Unrelated', path: 'src/ReadConfig.cpp' }), 'ReadConfig'), 0);
});

test('scoreCandidate: 长句用句中的标识符 token 匹配，并打折扣', () => {
  const longQuery = '读配置的那个 ReadConfig 函数';
  const viaToken = scoreCandidate(candidate({ name: 'ReadConfig' }), longQuery);
  const direct = scoreCandidate(candidate({ name: 'ReadConfig' }), 'ReadConfig');
  assert.ok(viaToken > 0, `长句里的标识符应命中，实际 ${viaToken}`);
  assert.ok(viaToken < direct, `token 命中(${viaToken}) 应低于整名命中(${direct})`);
});

test('identifierTokens: 抽出标识符并按长度降序，过滤短词与常见冠词', () => {
  const tokens = identifierTokens('the ReadConfig of OHOS::Rosen is longName');
  assert.ok(tokens.includes('ReadConfig'));
  assert.ok(tokens.includes('OHOS::Rosen'));
  assert.ok(tokens.includes('longName'));
  assert.ok(!tokens.includes('the'));
  assert.ok(!tokens.includes('of'));
  assert.equal(tokens[0], 'OHOS::Rosen', `最长 token 应排第一，实际 ${JSON.stringify(tokens)}`);
});

/* ------------------------------------------------------------------ */
/* 2. rankCandidates：排序、去重、截断                                   */
/* ------------------------------------------------------------------ */

test('rankCandidates: 高分在前，0 分排最后但不丢弃', () => {
  const ranked = rankCandidates([
    candidate({ name: 'UnrelatedThing', line: 9 }),
    candidate({ name: 'ReadConfig', line: 3 }),
    candidate({ name: 'ReadConfigFactory', line: 5 }),
  ], 'ReadConfig', 10);
  assert.equal(ranked[0]?.name, 'ReadConfig');
  assert.equal(ranked[1]?.name, 'ReadConfigFactory');
  assert.equal(ranked[2]?.name, 'UnrelatedThing', '0 分候选应保留，排在最后供模型参考');
});

test('rankCandidates: 同一 path:line 只保留一条', () => {
  const ranked = rankCandidates([
    candidate({ name: 'ReadConfig', path: 'src/a.cpp', line: 10, column: 1 }),
    candidate({ name: 'ReadConfig', path: 'src/a.cpp', line: 10, column: 30 }),
    candidate({ name: 'ReadConfig', path: 'src/b.cpp', line: 10 }),
  ], 'ReadConfig', 10);
  assert.equal(ranked.length, 2, `应去重到 2 条，实际 ${ranked.map((c) => c.id).join(', ')}`);
  const keys = ranked.map((c) => `${c.path}:${c.line}`);
  assert.equal(new Set(keys).size, keys.length, '去重后不应再有重复 path:line');
});

test('rankCandidates: limit 为 0 / 负数返回空数组，且总长不超过 MAX_CANDIDATES', () => {
  const many = Array.from({ length: MAX_CANDIDATES + 20 }, (_, index) =>
    candidate({ name: `ReadConfig${index}`, line: index + 1, path: `src/f${index}.cpp` }));
  assert.deepEqual(rankCandidates(many, 'ReadConfig', 0), []);
  assert.deepEqual(rankCandidates(many, 'ReadConfig', -3), []);
  assert.equal(rankCandidates(many, 'ReadConfig', 5).length, 5);
  assert.equal(rankCandidates(many, 'ReadConfig', 1000).length, MAX_CANDIDATES, '不得超过硬上限');
});

test('rankCandidates: 排序确定（同分按名字/路径/行号），两次调用结果一致', () => {
  const input = [
    candidate({ name: 'Beta', path: 'src/z.cpp', line: 2 }),
    candidate({ name: 'Alpha', path: 'src/z.cpp', line: 5 }),
    candidate({ name: 'Alpha', path: 'src/a.cpp', line: 5 }),
  ];
  const first = rankCandidates(input, 'a', 10).map((c) => c.id);
  const second = rankCandidates([...input].reverse(), 'a', 10).map((c) => c.id);
  assert.deepEqual(first, second, '同分时的排序必须与输入顺序无关');
});

/* ------------------------------------------------------------------ */
/* 3. parsePicks：只接受白名单里的 id，垃圾返回 []                       */
/* ------------------------------------------------------------------ */

test('parsePicks: 接受 picks 对象且只保留白名单内的 id', () => {
  const allowed = ['a.cpp:1:1', 'b.cpp:2:3'];
  assert.deepEqual(parsePicks('{"picks":["a.cpp:1:1","b.cpp:2:3"]}', allowed), ['a.cpp:1:1', 'b.cpp:2:3']);
});

test('parsePicks: 编造 / 越界 / 大小写不符的 id 一律丢弃', () => {
  const allowed = ['a.cpp:1:1'];
  const raw = JSON.stringify({ picks: ['a.cpp:1:1', 'made-up.cpp:9:9', 'A.CPP:1:1'] });
  assert.deepEqual(parsePicks(raw, allowed), ['a.cpp:1:1']);
});

test('parsePicks: 顶层数组形态也接受，重复 id 只保留一次，最多 5 条', () => {
  const allowed = ['1', '2', '3', '4', '5', '6', '7'];
  const raw = JSON.stringify(['1', '1', '2', '3', '4', '5', '6', '7']);
  assert.deepEqual(parsePicks(raw, allowed), ['1', '2', '3', '4', '5']);
});

test('parsePicks: 剥 ```json 围栏', () => {
  const allowed = ['x'];
  assert.deepEqual(parsePicks('```json\n{"picks":["x"]}\n```', allowed), ['x']);
});

test('parsePicks: 非 JSON / 结构不对 / 空串 → []，不抛错', () => {
  const allowed = ['x'];
  for (const raw of ['', '   ', 'not json', '{"picks":"x"}', '{"other":1}', '42', 'null', '[1,2]']) {
    assert.deepEqual(parsePicks(raw, allowed), [], `输入 ${JSON.stringify(raw)} 应返回 []`);
  }
  assert.deepEqual(parsePicks('{"picks":[]}', allowed), []);
});

test('parsePicks: 元素里的非字符串被忽略', () => {
  const allowed = ['x', 'y'];
  assert.deepEqual(parsePicks('{"picks":["x",1,null,{"id":"y"},"y"]}', allowed), ['x', 'y']);
});

/* ------------------------------------------------------------------ */
/* 4. isCandidatePath / scanDefinitions                                 */
/* ------------------------------------------------------------------ */

test('isCandidatePath: 接受源码扩展名，拒绝排除目录与其它扩展名', () => {
  assert.equal(isCandidatePath('src/main.cpp'), true);
  assert.equal(isCandidatePath('include/a.hpp'), true);
  assert.equal(isCandidatePath('a/b/readme.md'), false);
  assert.equal(isCandidatePath('node_modules/pkg/x.cpp'), false);
  assert.equal(isCandidatePath('build/generated.cpp'), false);
  assert.equal(isCandidatePath('out/x.cpp'), false);
  assert.equal(isCandidatePath('.git/hooks/x.ts'), false);
  assert.equal(isCandidatePath('src\\win\\style.h'), true, 'Windows 反斜杠路径也要认');
});

test('scanDefinitions: C++ 函数/类/宏/价举定义行', () => {
  const source = [
    '#include <cstdio>',
    '#define MAX_COUNT 8',
    'namespace demo {',
    'struct Config { int value; };',
    'enum class Mode { A, B };',
    'class ReadConfig {',
    'public:',
    '  int Load() const;',
    '};',
    'int ReadConfigFile(const char* path) {',
    '  return 0;',
    '}',
    'void Config::Load() const {}',
  ].join('\n');
  const defs = scanDefinitions(source, 'src/config.cpp');
  const names = defs.map((def) => `${def.kind}:${def.name}`);
  assert.ok(names.includes('macro:MAX_COUNT'), names.join(', '));
  assert.ok(names.includes('namespace:demo'), names.join(', '));
  assert.ok(names.includes('class:Config'), names.join(', '));
  assert.ok(names.includes('enum:Mode'), names.join(', '));
  assert.ok(names.includes('class:ReadConfig'), names.join(', '));
  assert.ok(names.includes('function:ReadConfigFile'), names.join(', '));
  // 缩进的 `return 0;` 不能被当成定义。
  assert.ok(!names.some((name) => name.endsWith(':return')), '语句关键字不应被当成定义');
});

test('scanDefinitions: 行号从 1 起，列号指向名字', () => {
  const defs = scanDefinitions('int Foo();\nvoid Bar() {\n}\n', 'a.h');
  const foo = defs.find((def) => def.name === 'Foo');
  const bar = defs.find((def) => def.name === 'Bar');
  assert.equal(foo?.line, 1);
  assert.equal(foo?.column, 5, 'int Foo 中 Foo 在第 5 列起（1-based）');
  assert.equal(bar?.line, 2);
});

test('scanDefinitions: TS / Python / Go 各自认得定义', () => {
  const ts = scanDefinitions('export function loadConfig() {}\nexport class Reader {}\n', 'src/a.ts');
  assert.deepEqual(ts.map((def) => def.name), ['loadConfig', 'Reader']);
  const py = scanDefinitions('class Reader:\n    def load(self):\n        pass\n', 'a.py');
  assert.deepEqual(py.map((def) => def.name), ['Reader', 'load']);
  const go = scanDefinitions('func LoadConfig() {}\ntype Reader struct {}\n', 'a.go');
  assert.deepEqual(go.map((def) => def.name), ['LoadConfig', 'Reader']);
});

test('scanDefinitions: 单文件上限生效，未知扩展名与空上限返回 []', () => {
  const source = Array.from({ length: 50 }, (_, index) => `int Fn${index}();`).join('\n');
  assert.equal(scanDefinitions(source, 'a.cpp', 3).length, 3);
  assert.equal(scanDefinitions('x', 'a.cpp', 0).length, 0);
  assert.deepEqual(scanDefinitions('int Foo();', 'a.md'), []);
});
