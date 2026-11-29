/**
 * `hover-ai index build` 的参数解析单测（M4）。
 *
 * 规格依据：`docs/design/05-engineering.md` §M4 的命令行契约。
 *
 * 只测纯函数 `parseArgs` 与帮助文本：**零网络、零文件 IO**。真正的建库行为在
 * `build.test.ts` 里测（复制 fixture 到临时目录 → 用真实的 `cache/sqlite.ts` 建库）。
 *
 * 为什么这份文件放在 `test/unit/index/`：`src/cli.ts` 本轮由本工作线独占，
 * 但这些断言的主题是 index 子命令，与 build/symboldb/staleness 一起看更完整；
 * `test/unit/cli/` 下的两份既有文件（explain / eval）**不改**，它们继续钉住
 * 原有行为不被 index 分支影响。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_INDEX_BATCH_SIZE,
  INDEX_USAGE,
  USAGE,
  parseArgs,
} from '../../../src/cli.ts';
import type { IndexArgs } from '../../../src/cli.ts';

/** 取 index 参数；缺失时直接失败，避免后面用 `!` 掩盖"index 字段没填"。 */
function indexArgsOf(argv: string[]): IndexArgs {
  const parsed = parseArgs(argv);
  assert.deepEqual(parsed.errors, [], `不该有解析错误：${JSON.stringify(parsed.errors)}`);
  assert.equal(parsed.command, 'index');
  assert.ok(parsed.index !== undefined, 'command 是 index 时必须带 index 字段');
  return parsed.index;
}

/** 断言 errors 里至少一条包含 `needle`。 */
function assertHasError(argv: string[], needle: string): void {
  const parsed = parseArgs(argv);
  assert.ok(
    parsed.errors.some((e) => e.includes(needle)),
    `errors 应包含「${needle}」，实际：${JSON.stringify(parsed.errors)}`,
  );
}

/* ------------------------------------------------------------------ */
/* 正常解析                                                             */
/* ------------------------------------------------------------------ */

test('parseArgs：index build --roots a b --out db 解析成 IndexArgs', () => {
  const args = indexArgsOf(['index', 'build', '--roots', 'src', 'include', '--out', 'x.db']);
  assert.equal(args.subcommand, 'build');
  assert.deepEqual(args.roots, ['src', 'include']);
  assert.equal(args.out, 'x.db');
  assert.equal(args.batch, DEFAULT_INDEX_BATCH_SIZE, '未给 --batch 时取默认 200');
});

test('parseArgs：--roots 可以重复给，取值按出现顺序合并', () => {
  const args = indexArgsOf([
    'index',
    'build',
    '--roots',
    'a',
    '--out',
    'x.db',
    '--roots',
    'b',
    'c',
  ]);
  assert.deepEqual(args.roots, ['a', 'b', 'c']);
});

test('parseArgs：--batch 取正整数', () => {
  const args = indexArgsOf(['index', 'build', '--roots', 'src', '--out', 'x.db', '--batch', '50']);
  assert.equal(args.batch, 50);
});

test('parseArgs：--json 与 --workspace 在 index 下可共用', () => {
  const parsed = parseArgs([
    'index',
    'build',
    '--roots',
    '.',
    '--out',
    'x.db',
    '--json',
    '--workspace',
    '/ws',
  ]);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.command, 'index');
  assert.equal(parsed.json, true);
  assert.equal(parsed.workspace, '/ws');
});

/* ------------------------------------------------------------------ */
/* 参数错误                                                             */
/* ------------------------------------------------------------------ */

test('parseArgs：缺子命令 / 缺 --roots / 缺 --out 都报错（退出码 1 的来源）', () => {
  assertHasError(['index'], '缺少 index 子命令');
  assertHasError(['index', 'build', '--out', 'x.db'], '缺少 --roots');
  assertHasError(['index', 'build', '--roots', 'src'], '缺少 --out');
});

test('parseArgs：未知子命令与多余位置参数都报错', () => {
  assertHasError(['index', 'rebuild', '--roots', 'sr'], '未知的 index 子命令');
  assertHasError(['index', 'build', '--roots', 'src', '--out', 'x.db', 'extra'], '不接受位置参数');
});

test('parseArgs：--roots 缺取值 / --batch 非正整数都报错', () => {
  assertHasError(['index', 'build', '--roots', '--out', 'x.db'], '--roots 缺少取值');
  assertHasError(['index', 'build', '--roots', 'src', '--out', 'x.db', '--batch', '0'], '--batch 必须是正整数');
  assertHasError(['index', 'build', '--roots', 'src', '--out', 'x.db', '--batch', 'abc'], '--batch 必须是正整数');
});

test('parseArgs：explain 专属参数出现在 index 下 → 报错', () => {
  assertHasError(
    ['index', 'build', '--roots', 'src', '--out', 'x.db', '--stats'],
    'index 不支持仅用于 explain 的选项',
  );
});

test('parseArgs：eval 专属参数出现在 index 下 → 报错（--out 豁免）', () => {
  assertHasError(
    ['index', 'build', '--roots', 'src', '--out', 'x.db', '--set', 'x.jsonl'],
    'index 不支持 eval 专用的选项',
  );
});

test('parseArgs：index 专属参数出现在 explain 下 → 报错', () => {
  assertHasError(['explain', 'a.cpp:1', '--roots', 'src'], 'explain 不支持 index 专用的选项');
  assertHasError(['eval', '--roots', 'src'], 'index 专用的选项');
});

/* ------------------------------------------------------------------ */
/* 帮助文本                                                             */
/* ------------------------------------------------------------------ */

test('index --help：走 INDEX_USAGE 而不是总帮助', () => {
  const parsed = parseArgs(['index', '--help']);
  assert.equal(parsed.command, 'help');
  assert.equal(parsed.helpTopic, 'index');
  assert.match(INDEX_USAGE, /hover-ai index build/);
  assert.match(INDEX_USAGE, /--roots/);
  assert.match(INDEX_USAGE, /--out/);
  assert.match(INDEX_USAGE, /--batch/);
  assert.match(INDEX_USAGE, /130/, '中断退出码 130 必须写进帮助');
});

test('总帮助里提到 index build（用户从 USAGE 能发现这条命令）', () => {
  assert.match(USAGE, /index build/);
});
