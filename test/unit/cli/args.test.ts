/**
 * T11：`src/cli.ts` 的参数解析单测。
 *
 * 只测 `parseArgs`（纯函数）；`main` 涉及文件、凭据、网关，归集成/端到端验收。
 * 设计依据：`docs/notes/m1-contracts.md` §7 与 `docs/design/05-engineering.md` §1。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseArgs, USAGE } from '../../../src/cli.ts';

/** 断言 errors 里至少一条包含 `needle`。 */
function assertHasError(argv: string[], needle: string): void {
  const parsed = parseArgs(argv);
  assert.ok(
    parsed.errors.some((e) => e.includes(needle)),
    `errors 应包含「${needle}」，实际：${JSON.stringify(parsed.errors)}`,
  );
}

test('位置形式 a.cpp:12 → position 目标，column 默认 0', () => {
  const parsed = parseArgs(['explain', 'a.cpp:12']);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.command, 'explain');
  assert.deepEqual(parsed.target, { kind: 'position', file: 'a.cpp', line: 12, column: 0 });
});

test('位置形式 a.cpp:12:5 → line 12、column 5', () => {
  const parsed = parseArgs(['explain', 'a.cpp:12:5']);
  assert.deepEqual(parsed.errors, []);
  const target = parsed.target;
  assert.ok(target !== null && target.kind === 'position');
  assert.equal(target.file, 'a.cpp');
  assert.equal(target.line, 12);
  assert.equal(target.column, 5);
});

test('位置形式行号不是数字 → 报「行号」', () => {
  assertHasError(['explain', 'a.cpp:abc'], '行号');
});

test('--symbol + --file → symbol 目标', () => {
  const parsed = parseArgs(['explain', '--symbol', 'Foo', '--file', 'a.cpp']);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.target, { kind: 'symbol', name: 'Foo', file: 'a.cpp' });
});

test('只给 --symbol 不给 --file → errors 非空', () => {
  const parsed = parseArgs(['explain', '--symbol', 'Foo']);
  assert.notEqual(parsed.errors.length, 0);
  assert.equal(parsed.target, null);
  assert.ok(parsed.errors.some((e) => e.includes('--file')));
});

test('位置形式与 --symbol 同时给 → 报「互斥」', () => {
  assertHasError(['explain', 'a.cpp:12', '--symbol', 'Foo', '--file', 'a.cpp'], '互斥');
});

test('--layer L2 → 报「M1 只支持」', () => {
  assertHasError(['explain', 'a.cpp:1', '--layer', 'L2'], 'M1 只支持');
});

test('--max-tokens 非数字报错；100 生效', () => {
  assert.notEqual(parseArgs(['explain', 'a.cpp:1', '--max-tokens', 'abc']).errors.length, 0);
  const ok = parseArgs(['explain', 'a.cpp:1', '--max-tokens', '100']);
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.maxTokens, 100);
});

test('--json --stats --dry-run --no-cache → 四个布尔都为 true', () => {
  const parsed = parseArgs(['explain', 'a.cpp:1', '--json', '--stats', '--dry-run', '--no-cache']);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.json, true);
  assert.equal(parsed.stats, true);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.noCache, true);
});

test('未知 flag → 报「未知参数」', () => {
  assertHasError(['explain', 'a.cpp:1', '--bogus'], '未知参数');
});

test('无参数 → command 为 help', () => {
  const parsed = parseArgs([]);
  assert.equal(parsed.command, 'help');
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.target, null);
});

test('--help / -h → command 为 help', () => {
  assert.equal(parseArgs(['--help']).command, 'help');
  assert.equal(parseArgs(['-h']).command, 'help');
  assert.equal(parseArgs(['explain', '--help']).command, 'help');
});

test('含空格的绝对路径完整保留（file 不被切碎）', () => {
  const parsed = parseArgs(['explain', '/tmp/a b/ my file.cpp:3']);
  assert.deepEqual(parsed.errors, []);
  const target = parsed.target;
  assert.ok(target !== null && target.kind === 'position');
  assert.equal(target.file, '/tmp/a b/ my file.cpp');
  assert.equal(target.line, 3);
});

test('Windows 风格路径里的 C: 不被当分隔符', () => {
  const parsed = parseArgs(['explain', 'C:\\src\\a.cpp:12']);
  assert.deepEqual(parsed.errors, []);
  const target = parsed.target;
  assert.ok(target !== null && target.kind === 'position');
  assert.equal(target.file, 'C:\\src\\a.cpp');
  assert.equal(target.line, 12);
});

test('默认值：layer L1、workspace 为 cwd、model/maxTokens 未定义', () => {
  const parsed = parseArgs(['explain', 'a.cpp:1']);
  assert.equal(parsed.layer, 'L1');
  assert.equal(parsed.workspace, process.cwd());
  assert.equal(parsed.model, undefined);
  assert.equal(parsed.maxTokens, undefined);
});

test('--layer L0 生效；--model / --workspace 取到值', () => {
  const parsed = parseArgs([
    'explain', 'a.cpp:1', '--layer', 'L0', '--model', 'deepseek-v4-pro', '--workspace', '/tmp/ws',
  ]);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.layer, 'L0');
  assert.equal(parsed.model, 'deepseek-v4-pro');
  assert.equal(parsed.workspace, '/tmp/ws');
});

test('flag 缺值：--symbol 后面直接跟另一个 flag → 报缺值，不吞掉 flag', () => {
  const parsed = parseArgs(['explain', '--symbol', '--json', '--file', 'a.cpp']);
  assert.ok(parsed.errors.some((e) => e.includes('缺少取值')), JSON.stringify(parsed.errors));
});

test('parseArgs 是纯函数：不读 env、不退出、同一输入两次结果一致', () => {
  const argv = ['explain', 'a.cpp:1', '--json'];
  assert.deepEqual(parseArgs(argv), parseArgs(argv));
});

test('USAGE: --symbol 的示例用未限定名，不含 ::（findSymbolByName 只认裸名）', () => {
  // 示例若是 `RSMainThread::Init`，用户照抄会得到「找不到名为…的符号」。
  const symbolExample = USAGE.split('\n').filter((line) => /^\s+hover-ai explain --symbol/.test(line));
  assert.ok(symbolExample.length > 0, 'USAGE 里应至少有一条 --symbol 的示例');
  for (const line of symbolExample) {
    assert.ok(!line.includes('::'), `--symbol 示例不该用限定名：${line}`);
  }
  // 说明文字里要明确「按未限定名精确匹配」。
  assert.ok(USAGE.includes('未限定名'), `USAGE 应说明 --symbol 按未限定名匹配：\n${USAGE}`);
});
